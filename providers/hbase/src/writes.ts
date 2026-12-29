/**
 * The two writes. Each is one request that is sent once, behind a look at whether its table can be read: the server
 * keeps a write to a table that is disabled and tries it again for a long time, and it may be carried out long after the
 * run. The look and the write are two requests, so a table that is disabled between them is told of as a lost answer.
 *
 * A stop of the run does not break off a write that is out (client.ts). Whether it was carried out is told then, or that
 * it is not known, and nothing is asked for afterwards.
 */
import { shownBytes, textHead } from "./bytes";
import type { Send } from "./client";
import type { WriteCommand } from "./command";
import { HBaseError, MAY_HAVE_RUN, refusedBeforeSend, unwritten } from "./errors";
import { NAMES_ALONE } from "./filters";
import type { Row } from "./pages";
import { fits, type HBaseRequest } from "./requests";
import { writtenColumn } from "./rows";
import { checkColumns } from "./tables";

type WriteRequest = Extract<HBaseRequest, { readonly name: "put" | "delete" }>;

const TOO_LONG = "The row and the column are too long for the address of one request. Nothing was sent.";

const stopped = (sentence: string, fate?: HBaseError["fate"]): HBaseError =>
  new HBaseError("cancelled", `The run was stopped${sentence}`, fate);

/** `work` that comes before a write: whatever ends it, nothing was written. */
async function beforeWrite<Done>(work: Promise<Done>): Promise<Done> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof HBaseError)) throw error;
    throw unwritten(error.kind, error.message, true, error.status);
  }
}

/** Sends a write, and tells what became of it where `stop` came first. */
async function sent(send: Send, request: WriteRequest, stop: AbortSignal): Promise<void> {
  try {
    await send(request);
  } catch (error) {
    if (!stop.aborted || !(error instanceof HBaseError)) throw error;
    if (error.fate === "unknown") throw stopped(`. ${MAY_HAVE_RUN}`, "unknown");
    if (error.status === undefined) throw error;
    throw stopped(", and the server refused the write.", "not-written");
  }
  if (stop.aborted) throw stopped(", and the write was carried out.");
}

function requestOf(command: WriteCommand): WriteRequest {
  const { table, row, column } = command;
  if (command.name === "put") {
    const { value, timestamp } = command;
    const { family, qualifier } = command.column;
    return { name: "put", table, row, column: writtenColumn(family, qualifier), value, timestamp };
  }
  return {
    name: "delete",
    table,
    row,
    column: column === undefined ? undefined : writtenColumn(column.family, column.qualifier),
  };
}

export async function write(send: Send, command: WriteCommand, stop: AbortSignal): Promise<Row> {
  const { table, row, column } = command;
  const request = requestOf(command);
  if (!fits(request)) throw refusedBeforeSend(TOO_LONG);
  const head = textHead(row);
  const look = {
    name: "scan",
    table,
    limit: 1,
    batchSize: 1,
    filter: NAMES_ALONE,
    ...(head.length === 0 ? {} : { startRow: head.toString("utf8") }),
  } as const;
  await beforeWrite(checkColumns(send, table, column === undefined ? [] : [column]));
  await beforeWrite(send(look));
  await sent(send, request, stop);
  return [
    shownBytes(row),
    request.column === undefined ? null : shownBytes(request.column),
    command.name === "put" ? "written" : "deleted",
  ];
}
