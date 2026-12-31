/**
 * The documents of a console statement, read as Studio asks for them. A small answer is read to its end and shaped as
 * one. Of a larger one the documents that came first are shaped, and the others are rows only as they are asked for: a
 * later document adds the columns that none before it had, and what is to say of all of them is said at the end.
 */
import {
  type BatchLimit,
  type Column,
  readerSource,
  type ResultSource,
  ROW_QUEUE_BYTES,
  type RowBatch,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import type { AnswerElements } from "../answer-list";
import type { FirestoreTarget } from "../names";
import {
  batchGetEntry,
  createDocumentRows,
  type DocumentRows,
  missingWarnings,
  readQueryStream,
  type ShapedResult,
} from "../results";
import type { FirestoreAnswer } from "../transport";
import type { RestDocument } from "../values";
import type { ResultShape } from "./compile";

/** The shapes whose rows are documents. */
export type DocumentsShape = Extract<ResultShape, { kind: "documents" | "document" | "getAll" }>;

/** The rows behind the ones a run answered, which are still to be read. */
export interface LaterRows {
  /** What the first of them takes, where it is a large one. */
  readonly nextRowBytes: number | undefined;
  read(): Promise<RowBatch>;
  /** Lets go of the answer, and says what is to say of all its rows that were read. */
  close(): Omit<SourceEnd, "rowCount">;
}

/** A result whose first rows are here. */
export interface OpenResult {
  readonly shaped: ShapedResult;
  readonly later: LaterRows;
}

/** The documents of an answer as they are read. */
class LaterDocuments implements LaterRows {
  private readonly rows: DocumentRows;
  /** The documents that are not there, in the order they were named. */
  private readonly missing = new Set<string>();
  private failure: { readonly error: unknown } | undefined;

  constructor(
    private readonly answer: FirestoreAnswer,
    private readonly shape: DocumentsShape,
    private readonly target: FirestoreTarget,
    readonly nextRowBytes: number | undefined,
  ) {
    this.rows = createDocumentRows(shape.kind === "documents" ? shape.select : undefined, target);
  }

  /** The rows of the documents that came first. */
  first(elements: readonly unknown[]): ShapedResult {
    return { ...this.rows.first(this.documentsOf(elements)), warnings: [] };
  }

  async read(): Promise<RowBatch> {
    if (this.failure !== undefined) throw this.failure.error;
    try {
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- one read after the other. What it brings is handed on at once.
        const batch = this.batchOf(await this.answer.read());
        if (batch !== undefined) return batch;
      }
    } catch (error) {
      this.failure = { error };
      this.answer.close();
      throw error;
    }
  }

  close(): Omit<SourceEnd, "rowCount"> {
    this.answer.close();
    if (this.failure !== undefined) return {};
    const messages = [...this.rows.warnings(), ...missingWarnings(this.shape.kind, [...this.missing])];
    return messages.length === 0 ? {} : { warnings: messages.map((message) => ({ message })) };
  }

  /** The rows of `read`, or undefined where it holds no document and says nothing else. */
  private batchOf({ elements, done, nextRowBytes }: AnswerElements): RowBatch | undefined {
    const documents = this.documentsOf(elements);
    if (documents.length === 0 && !done && nextRowBytes === undefined) return undefined;
    const { rows, newColumns } = this.rows.later(documents);
    return {
      rows,
      done,
      ...(newColumns.length === 0 ? {} : { newColumns }),
      ...(nextRowBytes === undefined ? {} : { nextRowBytes }),
    };
  }

  private documentsOf(elements: readonly unknown[]): readonly RestDocument[] {
    if (this.shape.kind === "documents") return readQueryStream(elements).documents;
    const found: RestDocument[] = [];
    for (const element of elements) {
      const { path, document } = batchGetEntry(element, this.target);
      if (document === null) this.missing.add(path);
      else found.push(document);
    }
    return found;
  }
}

/** The JSON of the whole answer where it is small, or else the rows of the documents that came first and the others. */
export async function readDocuments(
  answer: FirestoreAnswer,
  shape: DocumentsShape,
  target: FirestoreTarget,
): Promise<{ readonly json: unknown } | OpenResult> {
  const elements: unknown[] = [];
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one read after the other.
      const read = await answer.read();
      for (const element of read.elements) elements.push(element);
      if (read.done) return { json: answer.rest ?? elements };
      // A document whose size is said has come so far by then that the answer is no small one.
      if (answer.bytes < ROW_QUEUE_BYTES) continue;
      const later = new LaterDocuments(answer, shape, target, read.nextRowBytes);
      return { shaped: later.first(elements), later };
    }
  } catch (error) {
    answer.close();
    throw error;
  }
}

/**
 * The source of the rows a run answered, `first`, and of the `later` ones. Its close says how many there were where all
 * of them were read.
 */
export function openSource(
  columns: readonly Column[],
  first: readonly (readonly unknown[])[],
  later: LaterRows,
): ResultSource {
  let held: readonly (readonly unknown[])[] | undefined = first;
  /** The rows the host took. It may close before it took every row that was read. */
  let answered = 0;
  let ended = false;
  const reader = {
    read(): Promise<RowBatch> {
      if (held === undefined) return later.read();
      const rows = held;
      held = undefined;
      const { nextRowBytes } = later;
      if (rows.length === 0 && nextRowBytes === undefined) return later.read();
      return Promise.resolve({ rows, done: false, ...(nextRowBytes === undefined ? {} : { nextRowBytes }) });
    },
    async close(): Promise<SourceEnd> {
      return { ...(ended ? { rowCount: answered } : {}), ...later.close() };
    },
  };
  const source = readerSource(columns, reader, { sparseRows: true });
  return Object.freeze({
    ...source,
    async next(limit: BatchLimit): Promise<RowBatch> {
      const batch = await source.next(limit);
      answered += batch.rows.length;
      ended = batch.done;
      return batch;
    },
  });
}
