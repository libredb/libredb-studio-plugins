/**
 * The one way records are written: the ids a write names are looked up first, since the server's answer to an `add` or
 * an `update` does not say which records it left as they were. The look and the write are two requests, so a
 * record another client adds or deletes between them is treated as the server does.
 */
import { type ResultSource, rowsSource } from "@libredb/provider-sdk/calls";
import { memberOf } from "./answer";
import type { Send } from "./client";
import { beforeWrite, ChromadbError } from "./errors";
import type { OperationName } from "./operations";
import type { EditorRequest } from "./request";
import { idsOf } from "./rows";

export interface Place {
  readonly database: string;
  /** The collection's id. */
  readonly id: string;
}

type Write = Extract<OperationName, "add" | "update" | "upsert" | "delete">;

const NOT_COUNTED = "This server does not say how many records it deleted.";
const count = (value: number): string => value.toLocaleString("en-US");
/** `part` of `all` ids as a sentence starts with them. */
const some = (part: number, all: number): string =>
  all === 1 ? "The id is" : `${count(part)} of the ${count(all)} ids ${part === 1 ? "is" : "are"}`;

/** How many of `ids` the collection holds. */
async function thereOf(send: Send, place: Place, ids: readonly string[]): Promise<number> {
  const body = JSON.stringify({ ids, include: [], limit: ids.length });
  const answer = await send({ route: "get", ...place, body });
  const there = new Set(idsOf(answer.body, ids.length));
  return ids.filter((id) => there.has(id)).length;
}

function refusesWith(operation: Write, there: number, all: number): string | undefined {
  const it = all === 1 ? "it" : "them";
  if (operation === "add" && there > 0) {
    return `${some(there, all)} in the collection already, and add makes new records only. Use upsert to replace ${it}. Nothing was written.`;
  }
  if (operation === "update" && there < all) {
    return `${some(all - there, all)} not in the collection, and update changes only records that are there. Use upsert to add ${it}. Nothing was written.`;
  }
  return undefined;
}

export interface Written {
  readonly result: ResultSource;
  readonly notices: readonly string[];
}

const oneRow = (cells: Readonly<Record<string, unknown>>): ResultSource =>
  rowsSource(
    Object.keys(cells).map((name) => ({ name })),
    [Object.values(cells)],
    1,
  );

export async function writeRecords(send: Send, place: Place, request: EditorRequest): Promise<Written> {
  const { ids, body } = request;
  const operation = request.operation as Write;
  const write = () => send({ route: operation, ...place, body: JSON.stringify(body) });
  if (operation === "delete" && (Object.hasOwn(body, "where") || Object.hasOwn(body, "where_document"))) {
    const deleted = memberOf((await write()).body, "deleted");
    return typeof deleted === "number"
      ? { result: oneRow({ deleted }), notices: [] }
      : { result: oneRow({ deleted: null }), notices: [NOT_COUNTED] };
  }
  const there = await beforeWrite(thereOf(send, place, ids));
  const refused = refusesWith(operation, there, ids.length);
  if (refused !== undefined) throw new ChromadbError("query", refused);
  await write();
  const told = operation === "upsert" || operation === "delete" ? { there_before: there } : {};
  return { result: oneRow({ ids: ids.length, ...told }), notices: [] };
}
