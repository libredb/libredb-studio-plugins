/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: every write that can change or delete a record that is there. An `add` asks
 * nothing, because it is not sent where one of its ids is in the collection.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { readRequest } from "./request";
import { refuseWrite } from "./write-policy";

export function chromadbConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const request = readRequest(text);
  if ("refusal" in request) return { kind: "refusal", sentence: request.refusal };
  const refused = refuseWrite(request, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: refused };
  const asks = request.writes && request.operation !== "add";
  return { kind: "operations", operations: asks ? [request.operation] : [] };
}
