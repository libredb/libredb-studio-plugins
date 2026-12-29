/**
 * What Studio asks before a request runs (`/statementLanguageData/confirmation/function`). A read by the topic's
 * settings loses nothing and is not asked about. One with `mayOpen` may delete messages, subscriptions or the topic
 * itself where the server's settings do not keep them, so it names its one operation.
 *
 * It reads the text with the parser the run uses, and what the run refuses before anything is sent is refused here in
 * the same words: Studio would otherwise ask about a request that cannot run, or run the parts of a text one by one.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { NO_MAY_OPEN } from "./opening";
import { readRequest } from "./request";

/** The operation as the manifest declares it, by the word the user writes. */
const OPENS = "mayOpen";

export function pulsarConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const request = readRequest(text);
  if ("refusal" in request) return { kind: "refusal", sentence: request.refusal };
  if (!request.mayOpen) return { kind: "operations", operations: [] };
  return connection?.readOnly === true
    ? { kind: "refusal", sentence: NO_MAY_OPEN }
    : { kind: "operations", operations: [OPENS] };
}
