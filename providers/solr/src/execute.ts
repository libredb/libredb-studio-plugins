/**
 * One run of the editor's text: read, held to the connection's read-only mode, and sent by its form. A write, a query
 * with a limit of its own and one that asks for facets are one request each, answered whole; a query without a limit is
 * read page by page (pages.ts).
 */
import {
  type ExecuteAnswer,
  type JsonCellText,
  type PageBound,
  type ResultSource,
  sparseRowsSource,
} from "@libredb/provider-sdk/calls";
import { isObject } from "./answer";
import type { Answer, Send } from "./client";
import { createColumns } from "./columns";
import { asSentence, hasStatus, refusedBeforeSend, SolrError } from "./errors";
import { facetsSource } from "./facets";
import { KEY_NOT_READ, keyNotNamed, moreMatch, PARTIAL, unseen } from "./notices";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { type QueryRequest, readRequest, type WriteRequest } from "./request";
import { type Found, foundIn, lacksKey, rowsOf, uniqueKeyOf } from "./rows";
import type { Run } from "./runs";
import { refuseWrite } from "./write-policy";

export interface RunInput {
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly readOnly: boolean;
  readonly statement: string;
  readonly page: PageBound;
}

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

/** An answer that is whole: its page is the statement's own, whatever Studio's was. */
function whole(result: ResultSource, messages: readonly (string | undefined)[]): RunAnswer {
  const said = messages.filter((message) => message !== undefined);
  return { results: [result], warnings: said.map((message) => ({ message })), pageApplied: false };
}

function documentsSource(found: Found, key: string): ResultSource {
  const columns = createColumns();
  const named = columns.add(found.docs, found.highlighting !== undefined);
  const texts: JsonCellText[] = [];
  const rows = rowsOf(found, { shown: columns.shown(), key, firstRow: 0, texts });
  const source = sparseRowsSource(named, rows, rows.length);
  return texts.length === 0 ? source : Object.freeze({ ...source, jsonTexts: texts });
}

/** The documents of a query with a limit. */
async function documents(
  send: Send,
  { collection, body }: QueryRequest,
  answer: Answer,
  limit: number,
): Promise<RunAnswer> {
  const found = foundIn(answer, limit);
  const { numFound } = answer.body.response as { readonly numFound?: unknown };
  // The search had no use for the key, so it is read only where the answer has something to join by it.
  const key = found.highlighting === undefined ? undefined : await uniqueKeyOf(send, collection);
  const shown = key === undefined ? { docs: found.docs, highlighting: undefined } : found;
  const offset = (body.offset as number | undefined) ?? 0;
  return whole(documentsSource(shown, key ?? ""), [
    // Of a partial answer the count is partial too.
    answer.partial ? PARTIAL : moreMatch(numFound, offset, found.docs.length),
    found.highlighting !== undefined && key === undefined ? KEY_NOT_READ : undefined,
    key !== undefined && lacksKey(shown, key) ? keyNotNamed(key) : undefined,
  ]);
}

async function query(input: RunInput, request: QueryRequest): Promise<RunAnswer> {
  const { send, statement, page } = input;
  const { collection, body, limit, facets } = request;
  if (limit === undefined) {
    return {
      results: [await pagedRead({ ...input, request: { collection, body, text: statement } })],
      warnings: [],
      pageApplied: !("unlimited" in page),
    };
  }
  const answer = await send({ route: "select", name: collection, body: JSON.stringify(body) });
  if (!facets) return documents(send, request, answer, limit);
  const counted = answer.body.facets;
  return whole(facetsSource(isObject(counted) ? counted : {}), [answer.partial ? PARTIAL : undefined]);
}

const ADDED_BEFORE = "The documents before the refused one may have been added.";

async function write(send: Send, request: WriteRequest): Promise<RunAnswer> {
  const { operation, collection, body, options, documents: count } = request;
  try {
    await send({ route: "update", name: collection, options, body: JSON.stringify(body) });
  } catch (error) {
    const refused = operation === "add" && (count ?? 0) > 1 && (hasStatus(error, 400) || hasStatus(error, 409));
    if (!refused) throw error;
    throw new SolrError(error.kind, `${asSentence(error.message)} ${ADDED_BEFORE}`, error.status);
  }
  const waits = operation !== "commit" && Object.keys(options).length === 0;
  return whole(sparseRowsSource([{ name: "Result" }, { name: "Documents" }], [["Accepted", count]], 1), [
    waits ? unseen(collection) : undefined,
  ]);
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  let open = false;
  try {
    const request = readRequest(input.statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const refused = refuseWrite(request, input.readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const answer = await (request.writes ? write(input.send, request) : query(input, request));
    open = answer.results.some(({ runsWhole }) => runsWhole !== true);
    return answer;
  } finally {
    // A paged read lets go of its run as it is closed.
    if (!open) input.run.end();
  }
}
