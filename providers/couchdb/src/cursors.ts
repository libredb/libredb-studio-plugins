/**
 * How a read goes on after a part of it, for the two forms CouchDB has.
 *
 * A Mango query goes on from the bookmark each answer holds; the end is an answer shorter than what was asked for.
 *
 * The rows of a view, and of `_all_docs`, go on from a key: one row more than the part needs is asked for, and the next
 * part starts at that row, so documents written or deleted in between move nothing that was read. A view may hold one
 * key and id several times. A part that starts inside such a run asks for the row read last once more and drops it;
 * where that row is not the first one, the run has changed, and the part is asked for again from the key, without the
 * rows of the run it answers. Where a row is no place to start from, because the rows are reduced, or are those of a
 * list of keys, or a key was not read whole, or the server orders another key as equal to it, the read goes on by the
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
  /** The rows of the answer to `request(count)`, none of them read before, and the place after them, undefined at the end. */
  advance(answer: Answer, count: number): { readonly rows: readonly JsonObject[]; readonly next: Cursor | undefined };
}

const INDEX_IS_BUILT =
  'A first read waits until its index is built, and the build goes on: run it again later, or write "update": false to read what is there.';

type Members = Readonly<Record<string, unknown>>;

/** What every request of the read `request` holds beside its body. */
function addressOf({ operation, db, partition, design, view, body }: EditorRequest): Omit<CouchRequest, "body"> {
  const route = operation === "find" ? "find" : operation === "view" ? "view" : "allDocs";
  const waits = route !== "allDocs" && (!Object.hasOwn(body, "update") || body.update === true);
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

/** The row a part starts at. */
interface StartRow {
  /** The members that name it. */
  readonly place: Members;
  /** Its key and its id. */
  readonly same: string;
  /** How many rows with the same key and id were read, the last of which the part asks for once more. */
  readonly before: number;
  /** Whether that run of rows has changed, so that every row of it the answer starts with is one that was read. */
  readonly changed: boolean;
}

/** Where a part starts: at a row, or behind as many rows as `skip` says. */
type Start = { readonly read: number } & ({ readonly row: StartRow } | { readonly skip: number });

const sameAs = (row: JsonObject): string => JSON.stringify([row.key, row.id]);

/**
 * What an answer that should start at `row` holds of the rows with its key and id: how many of them it starts with, or
 * that another row stands before one of them, which the server then orders as equal.
 */
function leadingRows(answered: readonly JsonObject[], { same }: StartRow): number | "mixed" {
  const other = answered.findIndex((each) => sameAs(each) !== same);
  if (other === -1) return answered.length;
  return answered.slice(other).some((each) => sameAs(each) === same) ? "mixed" : other;
}

function rowsCursor(request: EditorRequest, start: Start, byCount: boolean): Cursor {
  const { body, skip: first = 0, operation } = request;
  const row = "row" in start ? start.row : undefined;
  const skip = "row" in start ? start.row.before - 1 : start.skip;
  const from: Members = { ...row?.place, ...(skip > 0 ? { skip } : {}) };
  // One row more than the part has, to start the next one at, and the one that is asked for once more.
  const asked = (count: number): number => count + (row !== undefined && row.before > 0 ? 2 : 1);
  const behind = (read: number): Cursor => rowsCursor(request, { read, skip: first + read }, true);
  const at = (read: number, next: StartRow): Cursor => rowsCursor(request, { read, row: next }, false);
  return {
    request: (count) => ({
      ...addressOf(request),
      body: JSON.stringify({ ...body, ...from, limit: asked(count) }),
    }),
    advance(answer, count) {
      const answered = objectsOf(answer.body, "rows", asked(count));
      const leading = row === undefined ? 0 : leadingRows(answered, row);
      if (leading === "mixed") return { rows: [], next: behind(start.read) };
      if (row !== undefined && row.before > 1 && leading === 0) {
        return { rows: [], next: at(start.read, { ...row, before: 0, changed: true }) };
      }
      const known = row === undefined || (row.before === 0 && !row.changed) ? 0 : row.changed ? leading : 1;
      const unread = answered.slice(Math.min(known, leading));
      const full = answered.length === asked(count);
      if (!full && unread.length <= count) return { rows: unread, next: undefined };
      if (row !== undefined && unread.length === 0) {
        const before = Math.max(row.before - 1, 0) + leading;
        return { rows: [], next: at(start.read, { ...row, before }) };
      }
      const rows = unread.slice(0, Math.min(count, unread.length - 1));
      const next = unread[rows.length] as JsonObject;
      const read = start.read + rows.length;
      if (byCount || answer.cut || !answered.every(({ id }) => typeof id === "string")) {
        return { rows, next: behind(read) };
      }
      const same = sameAs(next);
      let before = 0;
      while (before < rows.length && sameAs(rows[rows.length - 1 - before] as JsonObject) === same) before += 1;
      // A run of the same rows may have begun in a part before this one.
      if (before === rows.length && row?.same === same) before += row.before;
      const place = { startkey: next.key, ...(operation === "view" ? { startkey_docid: next.id } : {}) };
      return { rows, next: at(read, { place, same, before, changed: false }) };
    },
  };
}

/** The start of the read `request` asks for. */
export function firstCursor(request: EditorRequest): Cursor {
  const { operation, skip = 0, body } = request;
  if (operation === "find") return queryCursor(request, skip === 0 ? {} : { skip });
  return rowsCursor(request, { read: 0, skip }, Object.hasOwn(body, "keys"));
}
