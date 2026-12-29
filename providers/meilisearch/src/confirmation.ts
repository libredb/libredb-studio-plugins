/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: an add, since a document with a known id is replaced whole, an update and a
 * delete. A delete by filter names no document, so it asks for the connection's name too, and shows the filter.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { readRequest } from "./request";
import { shownSentence } from "./shown";
import { refuseWrite } from "./write-policy";

/** The longest filter the dialog shows, as it is written there. */
const MAX_FILTER_SHOWN = 1_000;

function shownFilter(filter: unknown): string {
  const written = JSON.stringify(filter);
  const shown = shownSentence(written);
  return shown.length <= MAX_FILTER_SHOWN
    ? shown
    : `a filter of ${written.length.toLocaleString("en-US")} characters, too long to show`;
}

export function meilisearchConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const request = readRequest(text);
  if ("refusal" in request) return { kind: "refusal", sentence: request.refusal };
  const refused = refuseWrite(request, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: refused };
  if (!request.writes) return { kind: "operations", operations: [] };
  const operations = [request.operation];
  if (request.operation !== "delete" || request.filter === undefined) return { kind: "operations", operations };
  const target = `index "${request.index}": every document that matches ${shownFilter(request.filter)}, for good`;
  return { kind: "operations", operations, typed: { type: "connection-name", targets: [target] } };
}
