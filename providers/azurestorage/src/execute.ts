/** One run of the editor's text: entities and blobs page by page, or the next messages of a queue at once. */
import type { ExecuteAnswer, PageBound, ResultSource } from "@libredb/provider-sdk/calls";
import { askBlobs, blobColumns, cellsOfBlob } from "./blobs";
import type { Send } from "./client";
import { askEntities, cellsOfEntity, SYSTEM_PROPERTIES } from "./entities";
import { AzureError } from "./errors";
import { peekMessages } from "./messages";
import { KEY_RANGE, NO_ENTITY, WAY_ON } from "./notices";
import { type PagedRead, pagedRead } from "./pages";
import type { Positions } from "./positions";
import { type BlobsRequest, type EntitiesRequest, readRequest } from "./request";
import type { EntityPlace } from "./requests";
import type { Run } from "./runs";

export interface RunInput {
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
  /** Whether the sign-in is a SAS of a range of keys, so a table is seen in part. */
  readonly ofKeyRange: boolean;
  readonly clock?: () => number;
}

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

const SHOWN_ONCE = "A queue shows its next messages once. Run the read again.";

function entities(send: Send, { table, filter, select, limit }: EntitiesRequest, ofKeyRange: boolean): PagedRead {
  return {
    ask: (count, next, withinMs) =>
      askEntities(
        send,
        {
          table,
          count,
          ...(filter === undefined ? {} : { filter }),
          ...(select === undefined ? {} : { select }),
          ...(next === undefined ? {} : { next: next as EntityPlace }),
        },
        withinMs,
      ),
    cellsOf: cellsOfEntity,
    columns: [],
    first: SYSTEM_PROPERTIES,
    sameCount: true,
    limit,
    wayOn: WAY_ON.entities,
    always: ofKeyRange ? [KEY_RANGE] : [],
    empty: filter === undefined ? [] : [NO_ENTITY],
    partial: ofKeyRange,
  };
}

function blobs(send: Send, { limit, read: _, ...request }: BlobsRequest): PagedRead {
  const columns = blobColumns(request.include);
  return {
    ask: (count, next, withinMs) =>
      askBlobs(send, { ...request, count, ...(next === undefined ? {} : { marker: next as string }) }, withinMs),
    cellsOf: (item) => cellsOfBlob(item, columns),
    columns: Object.entries(columns).map(([name, type]) => ({ name, type })),
    first: [],
    sameCount: false,
    limit,
    wayOn: WAY_ON.blobs,
    always: [],
    empty: [],
    partial: false,
  };
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  const { send, run, statement, page, ofKeyRange } = input;
  let open = false;
  try {
    const request = readRequest(statement);
    if ("refusal" in request) throw new AzureError("refused-before-send", request.refusal);
    if (request.read === "messages") {
      if (!("unlimited" in page) && page.offset > 0) throw new AzureError("offset-unsupported", SHOWN_ONCE);
      const { source, notices } = await peekMessages(send, request);
      return { results: [source], warnings: notices.map((message) => ({ message })), pageApplied: false };
    }
    const read = request.read === "entities" ? entities(send, request, ofKeyRange) : blobs(send, request);
    const source: ResultSource = await pagedRead(read, input);
    open = true;
    return { results: [source], warnings: [], pageApplied: !("unlimited" in page) };
  } finally {
    // A paged read lets go of its run as it is closed.
    if (!open) run.end();
  }
}
