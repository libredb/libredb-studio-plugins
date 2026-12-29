/**
 * One run of the editor's text: read, held to the connection's read-only mode, and sent by its operation. Records are
 * read part by part (pages.ts); a search, a count and a write are answered whole.
 */
import {
  type ExecuteAnswer,
  type JsonCellText,
  type PageBound,
  type ResultSource,
  rowsSource,
  sparseRowsSource,
} from "@libredb/provider-sdk/calls";
import { memberOf } from "./answer";
import type { Send } from "./client";
import { createColumns, ownColumns } from "./columns";
import { beforeWrite, notChroma, refusedBeforeSend } from "./errors";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { type EditorRequest, readRequest } from "./request";
import { collectionIdOf } from "./routes";
import { cellsOf, keysLeftOut, rowsOfQuery } from "./rows";
import type { Run } from "./runs";
import { refuseWrite } from "./write-policy";
import { type Place, writeRecords } from "./writes";

export interface RunInput {
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly readOnly: boolean;
  /** The one database of the connection, or undefined where it has none. */
  readonly database: string | undefined;
  readonly statement: string;
  readonly page: PageBound;
}

const DEFAULT_DATABASE = "default_database";

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

/** An answer that is whole: its page is the statement's own, whatever Studio's was. */
function whole(result: ResultSource, messages: readonly string[]): RunAnswer {
  return { results: [result], warnings: messages.map((message) => ({ message })), pageApplied: false };
}

interface Located extends Place {
  /** Whether the collection never had a record: only its first one gives it a dimension, and no delete takes it back. */
  readonly unused: boolean;
}

/** The collection a text names, by the id the server gives it. */
async function locate({ send, database: connected }: RunInput, request: EditorRequest): Promise<Located> {
  const database = request.database ?? connected ?? DEFAULT_DATABASE;
  const { body } = await send({ route: "collection", database, collection: request.collection });
  return { database, id: collectionIdOf(memberOf(body, "id")), unused: memberOf(body, "dimension") === null };
}

async function query({ send }: RunInput, { unused, ...place }: Located, request: EditorRequest): Promise<RunAnswer> {
  const { include, embeddings, results, body } = request;
  const columns = createColumns(ownColumns(include, embeddings > 1));
  const own = columns.names().map((name) => ({ name }));
  // Not sent, since 1.0.0 gives such a collection the dimension of the search.
  if (unused) return whole(rowsSource(own, [], 0), []);
  const remedy = "Lower n_results, or leave embeddings or documents out of include.";
  const answer = await send({ route: "query", ...place, body: JSON.stringify(body), remedy });
  const { rows, leftOut } = rowsOfQuery(answer.body, include, { embeddings, results });
  const named = [...own, ...columns.add(rows)];
  const texts: JsonCellText[] = [];
  const source = sparseRowsSource(named, cellsOf(rows, columns.names(), 0, texts), rows.length);
  const result = texts.length === 0 ? source : Object.freeze({ ...source, jsonTexts: texts });
  return whole(result, keysLeftOut(leftOut));
}

async function count({ send }: RunInput, place: Place): Promise<RunAnswer> {
  const { body } = await send({ route: "count", ...place });
  if (typeof body !== "number") throw notChroma();
  return whole(rowsSource([{ name: "count" }], [[body]], 1), []);
}

async function answerOf(input: RunInput, request: EditorRequest): Promise<RunAnswer> {
  if (request.operation === "get") {
    const { result, notices } = await pagedRead({
      ...input,
      request,
      text: input.statement,
      async locate() {
        const { database, id } = await locate(input, request);
        return { database, id };
      },
    });
    return { ...whole(result, notices), pageApplied: !("unlimited" in input.page) };
  }
  const reads = request.operation === "query" || request.operation === "count";
  const located = await (reads ? locate(input, request) : beforeWrite(locate(input, request)));
  if (request.operation === "query") return query(input, located, request);
  const place = { database: located.database, id: located.id };
  if (request.operation === "count") return count(input, place);
  const { result, notices } = await writeRecords(input.send, place, request);
  return whole(result, notices);
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  let open = false;
  try {
    const request = readRequest(input.statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const refused = refuseWrite(request, input.readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const answer = await answerOf(input, request);
    open = answer.results.some(({ runsWhole }) => runsWhole !== true);
    return answer;
  } finally {
    // A paged read lets go of its run as it is closed.
    if (!open) input.run.end();
  }
}
