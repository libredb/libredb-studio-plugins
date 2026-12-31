/**
 * The documents a `getAll()` names, up to a thousand, in the order it names them. Firestore answers them in an order of
 * its own, so one that comes before its turn waits, as text.
 *
 * What waits is bounded, so they are asked for a part at a time, each once the one before it was read: a hundred first,
 * and then as many as fit the bound by the size of those before. Where more waits all the same, the request is ended and
 * asked again, from the document whose turn it is, for fewer. Firestore then bills those that waited a second time.
 *
 * All of them are of one moment, the latest time the first request answered: by Firestore's reference the documents it
 * read before that did not change until then, and every later request reads as of it. Firestore does so for an hour.
 */
import { BATCH_MAX_BYTES, ROW_QUEUE_BYTES } from "@libredb/provider-sdk/calls";
import type { AnswerElements } from "../answer-list";
import { LIMITS } from "../constants";
import { QueryError } from "../kinds";
import { type FirestoreTarget, fullDocumentName } from "../names";
import { readTimeText } from "../requests";
import { batchGetEntry, RESULT_SENTENCES } from "../results";
import type { FirestoreAnswer } from "../transport";

export const REQUESTED_SENTENCES = {
  noReadTime:
    "Firestore did not say when it read the first of these documents, so the others cannot be read as of the same time; name fewer documents",
  readTimeRefused: (readTime: string): string =>
    `The documents of this getAll are read as they were at ${readTime}, which Firestore does for an hour; run it again to read them as they are now`,
} as const;

/** The request whose answer is read. */
interface Part {
  readonly answer: FirestoreAnswer;
  /** How many documents it answered. */
  seen: number;
}

/** A document that waits for its turn, null for one that Firestore said is missing. */
type Waiting = Buffer | null;

export class RequestedDocuments implements FirestoreAnswer {
  /** An answer of another form is a failure here. */
  readonly rest = undefined;
  private readBefore = 0;
  /** The place whose turn it is, and the one behind the documents that were asked for. */
  private at = 0;
  private end = 0;
  private most: number = LIMITS.getAllPart;
  private part: Part | undefined;
  private waiting = new Map<string, Waiting>();
  private waitingBytes = 0;
  /** The latest time of the first request's documents, and whether that is settled since a later one was sent. */
  private readTime: string | undefined;
  private isLater = false;
  /** Whether the size of a large document was said and no document was answered since. */
  private announced = false;

  /**
   * `ask` sends one request for the documents of these full names, as they were at `readTime` where one is stated,
   * `order` holds the paths of all, and `endRequest` ends a request that was not answered yet.
   */
  constructor(
    private readonly ask: (names: readonly string[], readTime?: string) => Promise<FirestoreAnswer>,
    private readonly order: readonly string[],
    private readonly target: FirestoreTarget,
    private readonly endRequest: () => void,
  ) {}

  get bytes(): number {
    return this.readBefore + (this.part?.answer.bytes ?? 0);
  }

  async read(): Promise<AnswerElements> {
    for (;;) {
      const ready = this.ready();
      if (ready !== undefined) return ready;
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      if (this.part === undefined) this.part = await this.nextPart();
      // oxlint-disable-next-line no-await-in-loop -- as above. What was read is handed on, so that no wait keeps it.
      const read = this.take(this.part, await this.part.answer.read());
      if (read !== undefined) return read;
    }
  }

  close(): void {
    this.endRequest();
    this.part?.answer.close();
    this.waiting.clear();
  }

  private async nextPart(): Promise<Part> {
    // Something was read before every request but the first.
    this.isLater = this.readBefore > 0;
    if (this.isLater && this.readTime === undefined) throw new QueryError(REQUESTED_SENTENCES.noReadTime);
    const paths = new Set<string>();
    while (this.end < this.order.length && (paths.size < this.most || paths.has(this.order[this.end]!))) {
      paths.add(this.order[this.end]!);
      this.end += 1;
    }
    const names = [...paths].map((path) => fullDocumentName(this.target, path.split("/")));
    return { answer: await this.ask(names, this.readTime), seen: 0 };
  }

  /** What waited and whose turn it is, or the end; undefined where more has to be read. */
  private ready(): AnswerElements | undefined {
    const elements: unknown[] = [];
    for (let bytes = 0; this.at < this.end && bytes < ROW_QUEUE_BYTES;) {
      const text = this.waiting.get(this.order[this.at]!);
      if (text === undefined) break;
      const size = text?.length ?? 0;
      if (size >= BATCH_MAX_BYTES && (elements.length > 0 || !this.announced)) {
        this.announced = true;
        return { elements, done: false, nextRowBytes: size };
      }
      bytes += size;
      elements.push(text === null ? this.missing() : (JSON.parse(text.toString("utf8")) as unknown));
      this.passed();
    }
    if (elements.length > 0) return this.answered(elements);
    return this.part === undefined && this.at === this.order.length ? { elements, done: true } : undefined;
  }

  private answered(elements: readonly unknown[]): AnswerElements {
    this.announced = false;
    return { elements, done: false };
  }

  private missing(): unknown {
    return { missing: fullDocumentName(this.target, this.order[this.at]!.split("/")) };
  }

  /** Goes on to the next place of the order, and lets go of the document of this one unless another place that was asked for is its too. */
  private passed(): void {
    const path = this.order[this.at]!;
    this.at += 1;
    if (this.isWanted(path)) return;
    this.waitingBytes -= this.waiting.get(path)?.length ?? 0;
    this.waiting.delete(path);
  }

  private isWanted(path: string): boolean {
    const place = this.order.indexOf(path, this.at);
    return place !== -1 && place < this.end;
  }

  /** The documents of `read` whose turn it is; the others wait. */
  private take(part: Part, read: AnswerElements): AnswerElements | undefined {
    if (read.done) return this.finish(part);
    if (read.nextRowBytes !== undefined) {
      if (this.announced) return undefined;
      this.announced = true;
      return read;
    }
    const elements: unknown[] = [];
    for (const element of read.elements) {
      const { path, document } = batchGetEntry(element, this.target);
      part.seen += 1;
      if (!this.isLater) this.noteTime(element);
      const isNext = this.at < this.end && path === this.order[this.at];
      if (isNext) {
        elements.push(element);
        this.at += 1;
      }
      if (this.isWanted(path)) this.hold(path, document === null ? null : Buffer.from(JSON.stringify(element)));
    }
    if (this.waitingBytes > LIMITS.readAheadBytes) this.askAgain(part);
    return elements.length === 0 ? undefined : this.answered(elements);
  }

  private noteTime(element: unknown): void {
    const time = readTimeText((element as { readonly readTime?: unknown }).readTime);
    if (time !== undefined && (this.readTime === undefined || time > this.readTime)) this.readTime = time;
  }

  private hold(path: string, text: Waiting): void {
    this.waitingBytes += (text?.length ?? 0) - (this.waiting.get(path)?.length ?? 0);
    this.waiting.set(path, text);
  }

  /** The part's answer ended: a document that it did not name is missing. */
  private finish(part: Part): undefined {
    if (part.answer.rest !== undefined) throw new QueryError(RESULT_SENTENCES.malformed("a document read"));
    for (const path of this.order.slice(this.at, this.end)) if (!this.waiting.has(path)) this.waiting.set(path, null);
    this.letGo(part);
    return undefined;
  }

  /** Ends the part's request, and leaves what waited to the next one. */
  private askAgain(part: Part): void {
    part.answer.close();
    this.waiting.clear();
    this.waitingBytes = 0;
    this.end = this.at;
    this.letGo(part);
    this.most = Math.max(1, Math.min(this.most, part.seen - 1));
  }

  /** What the part's documents took is what the next one's are expected to take. */
  private letGo(part: Part): void {
    this.part = undefined;
    const bytes = part.answer.bytes;
    this.readBefore += bytes;
    if (part.seen === 0) return;
    this.most = Math.max(1, Math.min(LIMITS.maxGetAllRefs, Math.floor((LIMITS.readAheadBytes * part.seen) / bytes)));
  }
}
