/**
 * An answer of Firestore's that holds documents in a list, read from its connection as they are asked for: the list
 * itself, as runQuery and batchGet answer it, or the member of an object, as a listing does.
 *
 * Up to 4 MiB are read ahead, so that an answer of that size gives its connection back although nobody asks for its
 * documents. They wait as the bytes that came, and a document's values are made only by the read that answers it, since
 * these take many times its text. What comes past them stays on the connection until there is room.
 *
 * A document that is large by itself is announced before it is read to its end (`nextRowBytes`), and what it holds is
 * counted before a value is made of it.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { type AnswerParts, jsonListReader } from "@libredb/provider-sdk/net";
import { type JsonBounds, jsonSize } from "@libredb/provider-sdk/values";
import { LIMITS } from "./constants";
import { QueryError } from "./kinds";

const MIB = 1024 * 1024;
/** How many bytes documents are made of at a time. */
const SLICE_BYTES = 64 * 1024;
/** Far deeper than the 20 levels Firestore nests a value, and well within what the runtime's parser can go down. */
const MAX_DEPTH = 1_000;

const NEWLINE = 0x0a;
const RETURN = 0x0d;
const TAB = 0x09;
const SPACE = 0x20;
const LIST_OPENS = 0x5b;
const OBJECT_OPENS = 0x7b;
/** Up to this length a line is copied byte by byte, which is then faster than a call of the runtime's copy. */
const SHORT_LINE = 32;

const count = (most: number): string => most.toLocaleString("en-US");

export const ANSWER_SENTENCES = Object.freeze({
  notJson: "Firestore answered with a body that is not JSON",
  documentTooLarge: `One document takes more than ${PAGE_MAX_BYTES / MIB} MiB as Firestore sends it, the most Studio reads of one; read fewer of its fields with .select(...)`,
  documentTooMany: `One document holds more than ${count(LIMITS.documentContainers)} values, the most Studio reads of one; read fewer of its fields with .select(...)`,
  tooManyValues: `Firestore's answer holds more than ${count(LIMITS.answerParts)} values, the most Studio reads at once; ask for fewer documents`,
  restTooLarge: `Firestore sent more than ${LIMITS.smallResponseBytes / MIB} MiB beside the documents of this answer, so Studio did not read it`,
});

const S = ANSWER_SENTENCES;

/** The JSON of `text`, once it is known to hold no more than `most`; `refused` says that it does. */
function parsedWithin(text: string, most: JsonBounds, refused: string): unknown {
  if (jsonSize(text, most).over !== undefined) throw new QueryError(refused);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new QueryError(S.notJson);
  }
}

/** The JSON of an answer that is read whole. */
export const parsedAnswer = (text: string): unknown =>
  parsedWithin(text, { parts: LIMITS.answerParts, depth: MAX_DEPTH }, S.tooManyValues);

const DOCUMENT_BOUNDS: JsonBounds = {
  parts: Number.POSITIVE_INFINITY,
  depth: MAX_DEPTH,
  containers: LIMITS.documentContainers,
};

/** The elements in `text`, a list of them. A shorter text cannot hold too many values. */
const parsedElements = (text: string): unknown =>
  text.length < BATCH_MAX_BYTES ? JSON.parse(text) : parsedWithin(text, DOCUMENT_BOUNDS, S.documentTooMany);

/** The elements of one read. */
export interface AnswerElements {
  /** At least one, unless the answer is `done` or says the size of the next. */
  readonly elements: readonly unknown[];
  readonly done: boolean;
  /** What the next element takes at the most, where it is a large one that the read after this makes. */
  readonly nextRowBytes?: number;
}

/** What an answer needs of the request it belongs to. */
export interface AnswerSource {
  readonly body: Pick<AnswerParts, "read" | "close">;
  /** Ends with the request: a cancel, the client's close, or the time the request may take. */
  readonly signal: AbortSignal;
  /** The failure of a request that `signal` ended. */
  readonly stopped: () => unknown;
  /** Counts the time of `wait`, which waits for Firestore, as the request's. */
  readonly timed: <T>(wait: Promise<T>) => Promise<T>;
  /** Throws the failure `value`, elements of the answer or all of it, holds in the place of documents. */
  readonly check: (value: unknown) => void;
  /** Called when the answer needs its connection no more, which may be more than once. */
  readonly over: () => void;
}

export class AnswerList {
  /** The bytes that were read, without the indentation. */
  bytes = 0;

  private readonly reader: ReturnType<typeof jsonListReader>;
  /** What came and was not read: full slices, and the one that fills, each memory of its own that goes once it was read. */
  private slices: Buffer[] = [];
  private last: Buffer = Buffer.alloc(0);
  private filled = 0;
  private held = 0;
  /** Whether what comes next is the indentation of a line. */
  private indented = false;
  private begun = false;
  /** The slices of an answer of another form than the one that was asked for. */
  private other: Buffer[] | undefined;
  private value: unknown;
  private announced = false;

  private ended = false;
  private failure: { readonly error: unknown } | undefined;
  private wake: (() => void) | undefined;
  private room: (() => void) | undefined;

  /** `member` is the name of the list in the answer's object, or null where the answer is the list. */
  constructor(
    private readonly source: AnswerSource,
    private readonly member: string | null,
  ) {
    this.reader = jsonListReader(member, parsedElements);
    source.signal.addEventListener("abort", this.onAbort, { once: true });
    if (source.signal.aborted) this.onAbort();
    void this.readAhead();
  }

  /**
   * What the answer says beside its elements, once it is done: the object with an empty list, or the whole answer where it
   * has another form than the one that was asked for. Undefined of a list.
   */
  get rest(): unknown {
    return this.value;
  }

  /** The elements that follow. It fails with what ended the answer otherwise, and so does every read after that. */
  async read(): Promise<AnswerElements> {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a slice is read only once the one before it held no element's end.
      if (this.held === 0 && !this.ended && this.failure === undefined) await this.source.timed(this.more());
      const read = this.take();
      if (read !== undefined) return read;
    }
  }

  /** Lets go of the answer and of its connection. A read that waits, and every later one, fails as cancelled. */
  close(): void {
    this.source.signal.removeEventListener("abort", this.onAbort);
    this.stop();
    this.source.body.close();
  }

  private readonly onAbort = (): void => this.stop();

  /** Nothing more is read, and nothing that waits is answered. The first reason stays. */
  private stop(): void {
    this.failure ??= { error: this.source.stopped() };
    this.drop();
    this.settle();
  }

  private drop(): void {
    this.slices = [];
    this.last = Buffer.alloc(0);
    this.filled = 0;
    this.held = 0;
  }

  /** The connection is needed no more, and whoever waits looks again. */
  private settle(): void {
    this.source.over();
    this.room?.();
    this.wake?.();
  }

  /** Settles once something came, the answer ended or it failed. */
  private more(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }

  private async readAhead(): Promise<void> {
    try {
      while (this.failure === undefined) {
        // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
        const part = await this.source.body.read();
        if (part === null) {
          this.ended = true;
          break;
        }
        // Closed or cancelled while the part was on its way.
        if (this.failure !== undefined) return;
        this.keep(part);
        this.wake?.();
        // oxlint-disable-next-line no-await-in-loop -- as above, once there is room for it.
        if (this.held >= LIMITS.readAheadBytes) await new Promise<void>((resolve) => (this.room = resolve));
      }
    } catch (error) {
      // What had come before a connection failed is read first: Firestore's own words may be in it.
      this.failure ??= { error };
    }
    this.settle();
  }

  /**
   * Keeps `part` without the spaces that indent its lines, which are half of the text of small values. A line's end is
   * kept: in a string it is no JSON, and the parser has to see it.
   */
  private keep(part: Buffer): void {
    for (let from = 0; from < part.length;) {
      if (this.indented) {
        while (from < part.length && part[from] === SPACE) from += 1;
        if (from === part.length) return;
        this.indented = false;
      }
      const end = part.indexOf(NEWLINE, from);
      const to = end === -1 ? part.length : end + 1;
      this.indented = end !== -1;
      this.copy(part, from, to);
      from = to;
    }
  }

  private copy(part: Buffer, from: number, to: number): void {
    this.held += to - from;
    for (let at = from; at < to;) {
      if (this.filled === this.last.length) {
        if (this.filled > 0) this.slices.push(this.last);
        this.last = Buffer.allocUnsafeSlow(SLICE_BYTES);
        this.filled = 0;
      }
      const stop = Math.min(to, at + this.last.length - this.filled);
      if (stop - at > SHORT_LINE) this.filled += part.copy(this.last, this.filled, at, stop);
      else for (let byte = at; byte < stop; byte += 1) this.last[this.filled++] = part[byte]!;
      at = stop;
    }
  }

  /** What the next slice brings, or undefined where no element ended in it. */
  private take(): AnswerElements | undefined {
    if (this.held === 0) {
      if (this.failure !== undefined) throw this.failure.error;
      return this.ended ? this.finish() : undefined;
    }
    const coming = this.reader.unfinished + Math.min(this.held, SLICE_BYTES);
    if (coming >= BATCH_MAX_BYTES && !this.announced) {
      this.announced = true;
      const most = this.ended ? this.reader.unfinished + this.held : PAGE_MAX_BYTES;
      return { elements: [], done: false, nextRowBytes: Math.min(most, PAGE_MAX_BYTES) };
    }
    const elements = this.fail(() => this.elementsOf(this.slice()));
    if (elements.length === 0) return undefined;
    this.announced = false;
    return { elements, done: false };
  }

  private slice(): Buffer {
    let slice = this.slices.shift();
    if (slice === undefined) {
      slice = this.last.subarray(0, this.filled);
      this.last = Buffer.alloc(0);
      this.filled = 0;
    }
    this.held -= slice.length;
    this.bytes += slice.length;
    if (this.held < LIMITS.readAheadBytes) {
      this.room?.();
      this.room = undefined;
    }
    return slice;
  }

  private elementsOf(slice: Buffer): readonly unknown[] {
    if (!this.begun) {
      const first = slice.find((byte) => byte !== SPACE && byte !== NEWLINE && byte !== RETURN && byte !== TAB);
      this.begun = first !== undefined;
      if (this.begun && first !== (this.member === null ? LIST_OPENS : OBJECT_OPENS)) this.other = [];
    }
    if (this.other !== undefined) {
      this.other.push(slice);
      if (this.bytes > LIMITS.smallResponseBytes) throw new QueryError(S.restTooLarge);
      return [];
    }
    let elements: readonly unknown[];
    try {
      elements = this.reader.take(slice);
    } catch (error) {
      throw error instanceof SyntaxError ? new QueryError(S.notJson) : error;
    }
    if (this.reader.unfinished > PAGE_MAX_BYTES) throw new QueryError(S.documentTooLarge);
    if (this.reader.rest > LIMITS.smallResponseBytes) throw new QueryError(S.restTooLarge);
    this.source.check(elements);
    return elements;
  }

  /** The end of the answer. One that broke off, or has something behind its list, is no JSON and no end. */
  private finish(): AnswerElements {
    const text = this.other === undefined ? this.reader.end() : Buffer.concat(this.other).toString("utf8");
    this.value = this.fail(() => {
      if (text === null) throw new QueryError(S.notJson);
      const rest = parsedAnswer(text);
      this.source.check(rest);
      return this.member === null && this.other === undefined ? undefined : rest;
    });
    return { elements: [], done: true };
  }

  /** What `read` answers. Where it throws, that is the answer's failure, and its connection is let go of. */
  private fail<T>(read: () => T): T {
    try {
      return read();
    } catch (error) {
      this.failure ??= { error };
      this.close();
      throw this.failure.error;
    }
  }
}
