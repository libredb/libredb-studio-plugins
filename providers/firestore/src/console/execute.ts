/**
 * One console run on the server (spec 5.4, 5.7): the statement parsed and compiled before any request, the one request
 * sent with the statement phase (a listing page by page up to its cap), and the answer shaped into a ConsoleRunResult
 * carrying every warning. The text runs as written (`executeStatement`), and a statement's own `.explain()` still plans
 * it (plan D4). A statement Studio's Explain button sends with the execute request field `plan` is planned, never run
 * (`planStatement`): compiled as the legacy Explain button's marker compiled it, plan-only with `analyze: false`, a
 * statement kind that has no plan or one that calls `.explain()` itself refused before any request; its answer is the
 * one plan row the explain shape reads.
 */
import { LIMITS, SENTENCES } from "../constants";
import { type ErrorContext, googleErrorOf } from "../errors";
import { QueryError, RefusedBeforeSendError } from "../kinds";
import type { FirestoreTarget } from "../names";
import type { FirestoreRequest } from "../requests";
import { listedDocuments, RESULT_SENTENCES, type ShapedResult, shapeResult, withoutFields } from "../results";
import type { DocumentsRequest, FirestoreAnswer, FirestoreClient } from "../transport";
import { type CompiledStatement, compileStatement, type ResultShape } from "./compile";
import { parseStatement } from "./parser";
import { type DocumentsShape, type LaterRows, type OpenResult, readDocuments } from "./reading";
import { REQUESTED_SENTENCES, RequestedDocuments } from "./requested";

export interface ExecuteDeps {
  readonly client: FirestoreClient;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly credential: ErrorContext["credential"];
  /** The credential's forms (`CallBase` in objects.ts); a Google message holding one is withheld (spec S7). */
  readonly secretForms?: readonly string[];
}

/** One run's answer: the shaped rows and columns, the row count, the time it took, and every warning. */
export interface ConsoleRunResult extends Omit<ShapedResult, "warnings"> {
  readonly rowCount: number;
  /** Milliseconds from the start of the run to its shaped answer. */
  readonly executionTime: number;
  readonly warnings?: readonly { readonly message: string }[];
  /**
   * The rows behind `rows`, where the answer is a large one: they are read as they are asked for, and `fields` and what
   * is said of them are those of the documents so far. Whoever asked for the run closes it.
   */
  readonly later?: LaterRows;
}

type Listing = Extract<FirestoreRequest, { kind: "listCollectionIds" | "listDocuments" }>;

/** Per listing: the answer's list key, the noun a malformed page is named by, and the most requests one run sends. */
const LISTINGS: Readonly<Record<Listing["kind"], { key: string; what: string; requests: number }>> = {
  listCollectionIds: { key: "collectionIds", what: "a collection listing", requests: LIMITS.idListingRequests },
  listDocuments: {
    key: "documents",
    what: "a document listing",
    requests: Math.ceil(LIMITS.consoleListDocumentsRows / LIMITS.collectionPageSizeUnmasked),
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One page of a listing. A document is let go of as soon as its name and its time were read. */
async function readPage(request: Listing, deps: ExecuteDeps, context: ErrorContext): Promise<unknown> {
  const options = { signal: deps.signal, context };
  if (request.kind === "listCollectionIds") return deps.client.send(request, options);
  const { elements, rest } = await readAll(await deps.client.open(request, options), listedDocuments);
  return elements.length > 0 && isRecord(rest) ? { ...rest, documents: elements } : rest;
}

/** Every element of `answer` as `keep` leaves it, and what the answer says beside them. */
async function readAll(answer: FirestoreAnswer, keep: (elements: readonly unknown[]) => unknown[]) {
  const elements: unknown[] = [];
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one read after the other. What it brings is handed on at once.
      done = await answer.read().then((read) => {
        for (const element of keep(read.elements)) elements.push(element);
        return read.done;
      });
    }
  } finally {
    answer.close();
  }
  return { elements, rest: answer.rest };
}

/** Every page of a listing up to its request cap, merged into one answer that keeps the last page token. */
async function readPages(request: Listing, deps: ExecuteDeps, context: ErrorContext): Promise<Record<string, unknown>> {
  const { key, what, requests } = LISTINGS[request.kind];
  const items: unknown[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < requests; page++) {
    // oxlint-disable-next-line no-await-in-loop -- each page's request carries the token the one before it returned.
    const answer = await readPage(pageToken === undefined ? request : { ...request, pageToken }, deps, context);
    const listed = isRecord(answer) ? (answer[key] ?? []) : undefined;
    if (!Array.isArray(listed)) throw new QueryError(RESULT_SENTENCES.malformed(what));
    items.push(...listed);
    const next = isRecord(answer) && typeof answer.nextPageToken === "string" ? answer.nextPageToken : "";
    if (next === "") return { [key]: items };
    pageToken = next;
  }
  return { [key]: items, nextPageToken: pageToken };
}

/**
 * Opens the answer of a statement whose rows are documents, under a signal that `ending` aborts too. Those of a `getAll`
 * come in the order it names them.
 */
async function openDocuments(
  request: DocumentsRequest,
  shape: DocumentsShape,
  deps: ExecuteDeps,
  context: ErrorContext,
): Promise<FirestoreAnswer> {
  if (shape.kind !== "getAll") return deps.client.open(request, { signal: deps.signal, context });
  const ending = new AbortController();
  const signal = AbortSignal.any([deps.signal, ending.signal]);
  const ask = async (documents: readonly string[], readTime?: string): Promise<FirestoreAnswer> => {
    if (readTime === undefined) return deps.client.open({ kind: "batchGet", body: { documents } }, { signal, context });
    try {
      return await deps.client.open({ kind: "batchGet", body: { documents, readTime } }, { signal, context });
    } catch (error) {
      // Its documents are named as the first request's were, so the time is what Firestore refuses of it.
      if (googleErrorOf(error)?.httpStatus !== 400) throw error;
      throw new QueryError(`${(error as Error).message} ${REQUESTED_SENTENCES.readTimeRefused(readTime)}`);
    }
  };
  return new RequestedDocuments(ask, shape.order, deps.client.target, () => ending.abort());
}

/** The statement compiled to its request; what the parser or the compiler refuses is refused before any request. */
function compiled(text: string, target: FirestoreTarget, explainButton: boolean): CompiledStatement {
  try {
    return compileStatement(parseStatement(text), text, { target, explainButton });
  } catch (error) {
    throw error instanceof QueryError ? new RefusedBeforeSendError(error.message, error.position) : error;
  }
}

/** One console statement, run: the text as the editor sent it. */
export function executeStatement(text: string, deps: ExecuteDeps): Promise<ConsoleRunResult> {
  return runStatement(text, deps, false);
}

/** One console statement, planned and never run: the text as the editor sent it with the execute request field plan. */
export function planStatement(text: string, deps: ExecuteDeps): Promise<ConsoleRunResult> {
  return runStatement(text, deps, true);
}

/** One console statement, run, or planned only where `explainButton`, as the Explain button's statement compiles. */
async function runStatement(text: string, deps: ExecuteDeps, explainButton: boolean): Promise<ConsoleRunResult> {
  const started = deps.now();
  const { target } = deps.client;
  const { request, shape, warnings } = compiled(text, target, explainButton);
  // The emulator ignores Query Explain (spec 4.3): refused before any request, with the emulator sentence of
  // constants.ts.
  if (shape.kind === "explain" && deps.client.mode === "emulator") {
    throw new RefusedBeforeSendError(SENTENCES.emulatorExplain);
  }
  const context: ErrorContext = {
    phase: "statement",
    credential: deps.credential,
    target,
    surface: "console",
    aggregation: request.kind === "runAggregationQuery",
    ...(deps.secretForms === undefined ? {} : { secretForms: deps.secretForms }),
  };
  const answered = await answerOf(request, shape, deps, context);
  const { shaped, later } = "json" in answered ? { shaped: shapeResult(answered.json, shape, target) } : answered;
  const messages = [...warnings, ...shaped.warnings];
  return {
    rows: shaped.rows,
    fields: shaped.fields,
    rowCount: shaped.rows.length,
    executionTime: deps.now() - started,
    ...(shaped.columnTypes === undefined ? {} : { columnTypes: shaped.columnTypes }),
    ...(shaped.vectorColumns === undefined ? {} : { vectorColumns: shaped.vectorColumns }),
    ...(messages.length === 0 ? {} : { warnings: messages.map((message) => ({ message })) }),
    ...(later === undefined ? {} : { later }),
  };
}

/** The whole answer's JSON, or the first rows of a large one and the ones behind them. */
async function answerOf(
  request: FirestoreRequest,
  shape: ResultShape,
  deps: ExecuteDeps,
  context: ErrorContext,
): Promise<{ readonly json: unknown; readonly later?: undefined } | OpenResult> {
  const options = { signal: deps.signal, context };
  if (request.kind === "listCollectionIds" || request.kind === "listDocuments") {
    return { json: await readPages(request, deps, context) };
  }
  if (shape.kind === "documents" || shape.kind === "document" || shape.kind === "getAll") {
    return readDocuments(
      await openDocuments(request as DocumentsRequest, shape, deps, context),
      shape,
      deps.client.target,
    );
  }
  // A query that is explained and run answers its documents too, of which only the count is shown.
  if (request.kind !== "runQuery") return { json: await deps.client.send(request, options) };
  const { elements, rest } = await readAll(await deps.client.open(request, options), withoutFields);
  return { json: rest ?? elements };
}
