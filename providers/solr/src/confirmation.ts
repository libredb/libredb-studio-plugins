/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: an add, since a document with a known id is replaced whole, and a delete. A
 * delete by query names no document, so it asks for the connection's name too, and shows the query.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { readRequest } from "./request";
import { shownSentence } from "./shown";
import { refuseWrite } from "./write-policy";

/** The longest query the dialog shows, as it is written there. */
const MAX_QUERY_SHOWN = 1_000;

function shownQuery(query: string): string {
  const shown = shownSentence(JSON.stringify(query));
  return shown.length <= MAX_QUERY_SHOWN
    ? shown
    : `a query of ${query.length.toLocaleString("en-US")} characters, too long to show`;
}

export function solrConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const request = readRequest(text);
  if ("refusal" in request) return { kind: "refusal", sentence: request.refusal };
  const refused = refuseWrite(request, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: refused };
  const { operation, collection } = request;
  if (operation === "query" || operation === "commit") return { kind: "operations", operations: [] };
  const operations = [operation];
  if (request.query === undefined) return { kind: "operations", operations };
  const target = `collection "${collection}": every document that matches ${shownQuery(request.query)}, for good`;
  return { kind: "operations", operations, typed: { type: "connection-name", targets: [target] } };
}
