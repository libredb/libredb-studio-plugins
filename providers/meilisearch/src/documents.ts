/**
 * A read of documents: those the request names by id in one answer, or all that match, part by part. The parts are told
 * apart by the primary key, so where the key may not read that, only what one answer holds is read.
 */
import { type JsonCellText, type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { type JsonObject, memberOf } from "./answer";
import type { Send } from "./client";
import { createColumns } from "./columns";
import { idOf } from "./documents-form";
import { isPermissionRefusal, isTooLarge, MeilisearchError, notMeilisearch } from "./errors";
import { followingReader, updatedAtIn } from "./follow";
import { PART, type Part, type Reader, tooLarge } from "./pages";
import type { ReadRequest } from "./request";
import { documentsIn, rowsOf } from "./rows";

const NO_KEY = `This connection's key may not read the index's primary key, so the documents cannot be followed from part to part. Write a limit of at most ${PART}.`;

export interface Named {
  readonly result: ResultSource;
  readonly notices: readonly string[];
}

/** The documents the request names, in the order the index has them. */
export async function readNamed(send: Send, request: ReadRequest, ids: readonly unknown[]): Promise<Named> {
  const { index, body } = request;
  const distinct = new Set(ids.map(idOf)).size;
  const asked = JSON.stringify({ ...body, ids, limit: distinct });
  let documents: readonly JsonObject[];
  try {
    documents = documentsIn((await send({ route: "fetch", index, body: asked })).body, "results", distinct);
  } catch (error) {
    if (!isTooLarge(error)) throw error;
    throw new MeilisearchError(error.kind, `${error.message} Name fewer ids, or the fields to read in fields.`);
  }
  const columns = createColumns("fields");
  const named = columns.add(documents);
  const texts: JsonCellText[] = [];
  const rows = rowsOf(documents, { names: columns.names(), firstRow: 0, texts });
  const missing = distinct - documents.length;
  const or = body.filter === undefined || body.filter === null ? "" : " or do not match the filter";
  return {
    result: Object.freeze({ ...sparseRowsSource(named, rows, rows.length), jsonTexts: texts }),
    notices:
      missing === 0
        ? []
        : [
            `${missing.toLocaleString("en-US")} of the ${distinct.toLocaleString("en-US")} ids are not in the index${or}.`,
          ],
  };
}

/** Reads `limit` documents in one answer, which is all it reads. */
function oneAnswer(send: Send, { index, body, offset }: ReadRequest, limit: number): Reader {
  let ended = false;
  const reader: Reader = {
    async next(): Promise<Part> {
      const asked = JSON.stringify({ ...body, offset, limit });
      try {
        const answer = await send({ route: "fetch", index, body: asked });
        const rows = documentsIn(answer.body, "results", limit);
        ended = true;
        return { rows, weight: answer.weight };
      } catch (error) {
        // Fewer documents would be a part, and nothing could follow it.
        throw isTooLarge(error) ? new MeilisearchError("query", tooLarge("fields")) : error;
      }
    },
    get ended() {
      return ended;
    },
    whole: true,
    weight: 0,
    onward: () => reader,
  };
  return reader;
}

/** What reads the documents that match, once the index has said by what they are told apart. */
export async function documentsReader(send: Send, request: ReadRequest): Promise<Reader> {
  const { index, body, limit, offset } = request;
  let looked: unknown;
  try {
    looked = (await send({ route: "index", index })).body;
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    if (limit === undefined || limit > PART) throw new MeilisearchError("permission", NO_KEY);
    return oneAnswer(send, request, limit);
  }
  const key = memberOf(looked, "primaryKey");
  // An index without a primary key never had a document.
  if (key === null) return oneAnswer(send, request, Math.min(limit ?? PART, PART));
  if (typeof key !== "string") throw notMeilisearch();
  return followingReader(send, { index, key, updatedAt: updatedAtIn(looked), body }, offset);
}
