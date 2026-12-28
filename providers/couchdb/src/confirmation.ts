/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: every write that can change a document that is there, which it can only with
 * that document's revision, or delete one. Nothing is typed to confirm, because each document is named with its
 * revision, and the server refuses one that has changed since.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { readRequest } from "./request";
import { refuseWrite } from "./write-policy";

export function couchdbConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const request = readRequest(text);
  if ("refusal" in request) return { kind: "refusal", sentence: request.refusal };
  const refused = refuseWrite(request, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: refused };
  const changes = request.docs.some((doc) => Object.hasOwn(doc, "_rev") || Object.hasOwn(doc, "_deleted"));
  return { kind: "operations", operations: changes ? [request.operation] : [] };
}
