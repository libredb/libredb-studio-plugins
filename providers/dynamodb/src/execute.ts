/**
 * One run of the editor's text: read, held to the connection's read-only mode, and sent by its form. A write and a
 * request with a limit of its own are sent once and answered whole; a read without a limit is read page by page
 * (pages.ts), and a count is added up to the end of the table.
 */
import {
  type ExecuteAnswer,
  type JsonCellText,
  type PageBound,
  readerSource,
  type ResultSource,
  type RowBatch,
  sparseRowsSource,
} from "@libredb/provider-sdk/calls";
import type { DynamoRequest, JsonObject, Send } from "./client";
import { createColumns } from "./columns";
import { DynamodbError, refusedBeforeSend } from "./errors";
import { createUsage } from "./notices";
import { MAX_REQUESTS, pagedRead, WAY_ON } from "./pages";
import type { Positions } from "./positions";
import { notDynamodb } from "./refusals";
import { type EditorRequest, readRequest } from "./request";
import { ASKS_CAPACITY, convertible, itemsFrom, itemsOf, lastKeyOf, rowsOf, textsOf } from "./rows";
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

/** The most cells one whole answer becomes: a row is as long as the items together have attributes, however few its own. */
const MAX_CELLS = 10_000_000;
const TOO_MANY_CELLS = `This answer makes more than ${MAX_CELLS.toLocaleString("en-US")} cells. Ask for fewer items with Limit, or for fewer attributes.`;

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

/** An answer that is whole: its page is the statement's own, whatever Studio's was. */
function whole(result: ResultSource, messages: readonly (string | undefined)[]): RunAnswer {
  const said = messages.filter((message) => message !== undefined);
  return { results: [result], warnings: said.map((message) => ({ message })), pageApplied: false };
}

/** The items of a whole answer as a result, those of a read as they are asked for. */
function itemsSource(items: readonly JsonObject[], writes: boolean): ResultSource {
  const columns = createColumns();
  const named = columns.add(items);
  if (items.length * named.length > MAX_CELLS) throw new DynamodbError("byte-budget-refusal", TOO_MANY_CELLS);
  const names = columns.names();
  const texts: JsonCellText[] = [];
  if (writes) {
    // Made at once, so that one that cannot be shown is told with what became of the write.
    const source = sparseRowsSource(named, rowsOf(items, names, 0, texts), items.length);
    return texts.length === 0 ? source : Object.freeze({ ...source, jsonTexts: texts });
  }
  const held = textsOf(items);
  let row = 0;
  const reader = {
    async read(): Promise<RowBatch> {
      const rows = rowsOf(itemsFrom(held, row, convertible(held, row, held.length)), names, row, texts);
      row += rows.length;
      return { rows, done: row === held.length };
    },
    close: () => Promise.resolve(),
  };
  const stated = { rowCount: held.length, sparseRows: true, runsWhole: true, jsonTexts: texts } as const;
  const source = readerSource(named, reader, stated);
  // The answer was whole as `execute` answered, so its close has no end to say.
  return Object.freeze({ ...source, close: async () => void (await source.close()) });
}

/** A request of either form that is sent once. */
async function once(send: Send, request: DynamoRequest, partiql: boolean): Promise<RunAnswer> {
  const { writes = false } = request;
  const { body } = await send(request);
  const usage = createUsage();
  usage.count(body);
  const item = body.Item ?? body.Attributes;
  const items = itemsOf(item === undefined ? body : { Items: [item] }, writes);
  const notice = usage.notice({ rows: items.length, partiql, writes });
  // A write says nothing of what it did, a delete of an item that was not there included.
  if (writes && items.length === 0) return whole(sparseRowsSource([{ name: "Result" }], [["Accepted"]], 1), [notice]);
  const goesOn = lastKeyOf(body) === undefined ? undefined : "The table goes on: leave Limit out to page through it.";
  try {
    return whole(itemsSource(items, writes), [notice, goesOn]);
  } catch (error) {
    if (!writes || !(error instanceof DynamodbError)) throw error;
    throw new DynamodbError(
      error.kind,
      `The write was carried out, and what it answered cannot be shown. ${error.message}`,
    );
  }
}

/** `Select: COUNT`, which answers figures in the place of items. */
async function count(send: Send, operation: "Query" | "Scan", body: JsonObject): Promise<RunAnswer> {
  const limited = Object.hasOwn(body, "Limit");
  const most = limited ? 1 : MAX_REQUESTS;
  const usage = createUsage();
  let [counted, scanned] = [0, 0];
  let next: unknown;
  do {
    // oxlint-disable-next-line no-await-in-loop -- each request goes on from the key the one before it answered.
    const { body: answer } = await send({
      operation,
      body: { ...body, ...ASKS_CAPACITY, ...(next === undefined ? {} : { ExclusiveStartKey: next }) },
      continues: next !== undefined,
    });
    const { Count: matched, ScannedCount: evaluated } = answer;
    if (typeof matched !== "number" || typeof evaluated !== "number") throw notDynamodb(false);
    counted += matched;
    scanned += evaluated;
    usage.count(answer);
    next = lastKeyOf(answer);
  } while (next !== undefined && usage.requests() < most);
  const short = limited
    ? "The table goes on: leave Limit out to count all of it."
    : `This is not the whole count: ${MAX_REQUESTS} requests are the most of one run. ${WAY_ON[operation]}`;
  return whole(sparseRowsSource([{ name: "Count" }, { name: "ScannedCount" }], [[counted, scanned]], 1), [
    usage.countNotice(),
    next === undefined ? undefined : short,
  ]);
}

function send(input: RunInput, request: EditorRequest): Promise<RunAnswer> {
  const { statement, page } = input;
  const paged = async (operation: "Query" | "Scan" | "ExecuteStatement", body: JsonObject): Promise<RunAnswer> => ({
    results: [await pagedRead({ ...input, request: { operation, body, text: statement } })],
    warnings: [],
    pageApplied: !("unlimited" in page),
  });
  const { writes } = request;
  if (request.form === "partiql") {
    const operation = "ExecuteStatement";
    const body = { Statement: request.statement };
    return writes
      ? once(input.send, { operation, body: { ...body, ...ASKS_CAPACITY }, writes }, true)
      : paged(operation, body);
  }
  const { operation, body } = request;
  if (operation === "Query" || operation === "Scan") {
    if (body.Select === "COUNT") return count(input.send, operation, body);
    if (!Object.hasOwn(body, "Limit")) return paged(operation, body);
  }
  return once(input.send, { operation, body: { ...body, ...ASKS_CAPACITY }, writes }, false);
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  let open = false;
  try {
    const request = readRequest(input.statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const refused = refuseWrite(request, input.readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const answer = await send(input, request);
    open = answer.results.some(({ runsWhole }) => runsWhole !== true);
    return answer;
  } finally {
    // A paged read lets go of its run as it is closed.
    if (!open) input.run.end();
  }
}
