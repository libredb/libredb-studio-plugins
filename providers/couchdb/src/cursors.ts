/**
 * How a read goes on after a part of it, for the two forms CouchDB has.
 *
 * A Mango query goes on from the bookmark each answer holds; the end is an answer shorter than what was asked for.
 *
 * The rows of a view, and of `_all_docs`, go on from a key: one row more than the part needs is asked for, and the next
 * part starts at that row, so documents written or deleted in between move nothing that was read. A view may hold one
 * key and id several times, so the rows already read of such a run are skipped. Where a row is no place to start from,
 * because the rows are reduced, or are those of a list of keys, or a key was not read whole, the read goes on by the
 * number of rows read.
 */
import { memberOf } from "./answer";
import type { JsonObject } from "./answer";
import type { Answer } from "./client";
import { notCouchdb } from "./errors";
import type { EditorRequest } from "./request";
import type { CouchRequest } from "./routes";
import { objectsOf } from "./rows";

/** A place in a result. */
export interface Cursor {
  /** The request for the `count` rows from here. */
  request(count: number): CouchRequest;
  /** The rows of the answer to `request(count)`, and the place after them, undefined at the end. */
  advance(answer: Answer, count: number): { readonly rows: readonly JsonObject[]; readonly next: Cursor | undefined };
}

const INDEX_IS_BUILT =
  'A first read waits until its index is built, and the build goes on: run it again later, or write "update": false to read what is there.';

type Members = Readonly<Record<string, unknown>>;

/** What every request of the read `request` holds beside its body. */
function addressOf({ operation, db, partition, design, view, body }: EditorRequest): Omit<CouchRequest, "body"> {
  const route = operation === "find" ? "find" : operation === "view" ? "view" : "allDocs";
  const waits = route !== "allDocs" && !Object.hasOwn(body, "update");
  return { route, db, partition, design, view, ...(waits ? { late: INDEX_IS_BUILT } : {}) };
}

function queryCursor(request: EditorRequest, from: Members): Cursor {
  return {
    request: (count) => ({
      ...addressOf(request),
      body: JSON.stringify({ ...request.body, ...from, limit: count }),
    }),
    advance({ body }, count) {
      const rows = objectsOf(body, "docs", count);
      if (rows.length < count) return { rows, next: undefined };
      const bookmark = memberOf(body, "bookmark");
      // A query that has none answers the text "nil", which the server does not take back.
      if (typeof bookmark !== "string" || bookmark === "nil") throw notCouchdb();
      return { rows, next: queryCursor(request, { bookmark }) };
    },
  };
}

interface Start {
  /** The members that say where the part starts. */
  readonly from: Members;
  /** The rows of the result before it. */
  readonly read: number;
  /** The key and the id of the row it starts at, and how many rows before it have the same, undefined for no such row. */
  readonly row: { readonly same: string; readonly before: number } | undefined;
  /** Whether the read goes on by the number of rows, which it then does to its end. */
  readonly byCount: boolean;
}

const sameAs = (row: JsonObject): string => JSON.stringify([row.key, row.id]);

function rowsCursor(request: EditorRequest, { from, read, row, byCount }: Start): Cursor {
  const { body, skip = 0, operation } = request;
  return {
    request: (count) => ({
      ...addressOf(request),
      body: JSON.stringify({ ...body, ...from, limit: count + 1 }),
    }),
    advance(answer, count) {
      const answered = objectsOf(answer.body, "rows", count + 1);
      const rows = answered.slice(0, count);
      const start = answered[count];
      if (start === undefined) return { rows, next: undefined };
      const after = read + rows.length;
      const counts = byCount || answer.cut || !answered.every(({ id }) => typeof id === "string");
      if (counts) {
        const next = { from: { skip: skip + after }, read: after, row: undefined, byCount: true };
        return { rows, next: rowsCursor(request, next) };
      }
      const same = sameAs(start);
      let before = 0;
      while (before < rows.length && sameAs(rows[rows.length - 1 - before] as JsonObject) === same) before += 1;
      // A run of the same rows may have begun in a part before this one.
      if (before === rows.length && row?.same === same) before += row.before;
      const place = {
        startkey: start.key,
        ...(operation === "view" ? { startkey_docid: start.id } : {}),
        ...(before === 0 ? {} : { skip: before }),
      };
      return { rows, next: rowsCursor(request, { from: place, read: after, row: { same, before }, byCount: false }) };
    },
  };
}

/** The start of the read `request` asks for. */
export function firstCursor(request: EditorRequest): Cursor {
  const from = request.skip === undefined || request.skip === 0 ? {} : { skip: request.skip };
  if (request.operation === "find") return queryCursor(request, from);
  return rowsCursor(request, { from, read: 0, row: undefined, byCount: Object.hasOwn(request.body, "keys") });
}
