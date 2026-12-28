/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: every write that can change an item that is there. An INSERT asks nothing,
 * since a server refuses it where the item exists. Nothing is typed to confirm, because each request writes one item at
 * most. A PutItem asks with a condition too: this reader does not judge what a condition keeps.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { nameOf, readRequest } from "./request";
import { refuseWrite } from "./write-policy";

export function dynamodbConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const request = readRequest(text);
  if ("refusal" in request) return { kind: "refusal", sentence: request.refusal };
  const refused = refuseWrite(request, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: refused };
  const name = nameOf(request);
  return { kind: "operations", operations: request.writes && name !== "INSERT" ? [name] : [] };
}
