/**
 * The one way a document is written: the documents of a `put`, a `delete` or a `bulk_docs` as one request, and what the
 * server answers of each. The server writes a list document by document, so some may be written where others are not:
 * `bulk_docs` shows each, and a write of one document fails where it was not written.
 */
import { type ResultSource, rowsSource } from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject } from "./answer";
import type { Send } from "./client";
import { asSentence, CouchdbError, notCouchdb } from "./errors";
import { CONFLICT, quoted, wordsOf } from "./refusals";
import type { EditorRequest } from "./request";

const COLUMNS = ["id", "rev", "error", "reason"] as const;
const FEWER_NODES =
  "The write was kept by fewer nodes than this database asks for. The server copies it when the others are back.";

/** The failure of a write of one document that was not written. */
function refusalOfRow(row: JsonObject, secretForms: readonly string[]): CouchdbError {
  const words = asSentence(wordsOf(row, secretForms) ?? "the server gave no reason");
  if (row.error === "conflict") return new CouchdbError("query", CONFLICT);
  if (row.error === "forbidden" || row.error === "unauthorized") {
    const reason = quoted(row.reason, secretForms);
    return new CouchdbError(
      "permission",
      `The database refused the document: ${reason === undefined ? words : asSentence(reason)}`,
    );
  }
  return new CouchdbError("query", `The document was not written: ${words}`);
}

export async function writeDocuments(
  send: Send,
  { operation, db, docs }: EditorRequest,
  secretForms: readonly string[],
): Promise<{ readonly result: ResultSource; readonly notices: readonly string[] }> {
  const { status, body } = await send({ route: "write", db, body: JSON.stringify({ docs }) });
  if (!Array.isArray(body) || body.length !== docs.length || !body.every(isObject)) throw notCouchdb(true);
  const rows = body as readonly JsonObject[];
  const failed = rows.filter((row) => Object.hasOwn(row, "error"));
  const [first] = failed;
  if (first !== undefined && operation !== "bulk_docs") throw refusalOfRow(first, secretForms);
  const cells = rows.map((row) =>
    COLUMNS.map((name) => {
      const value = Object.hasOwn(row, name) ? row[name] : undefined;
      if (name === "error" || name === "reason") return quoted(value, secretForms) ?? null;
      return typeof value === "string" ? value : null;
    }),
  );
  return {
    result: rowsSource(
      COLUMNS.map((name) => ({ name })),
      cells,
      cells.length,
    ),
    notices: [
      ...(status === 202 || rows.some((row) => row.accepted === true) ? [FEWER_NODES] : []),
      ...(failed.length > 0
        ? [`Not written: ${failed.length} of ${rows.length} documents. See error and reason.`]
        : []),
    ],
  };
}
