/**
 * rabbitread's confirmation reader, for the function table's slot `/statementLanguageData/confirmation/function`:
 * Studio calls it on its server with the statement alone, and its answer is the gate's whole answer (`decidesAlone`).
 *
 * It reads the text with the parser the console runs (`parseEditorRequest`), so what asks and what runs are one parse:
 * a peek names its one operation, and every other request names none, since a read changes nothing. A text the parser
 * refuses names none either: the console refuses it with the parser's sentence before anything is sent.
 */
import type { ConfirmationReading } from "@libredb/provider-sdk/calls";
import { QueryError } from "./errors";
import { parseEditorRequest } from "./request";

/** The one operation asked about, as the manifest declares it. */
const PEEK = "peek";

export function rabbitmqConfirmation(text: string): ConfirmationReading {
  try {
    return { kind: "operations", operations: "peek" in parseEditorRequest(text) ? [PEEK] : [] };
  } catch (error) {
    // The parser throws only its own refusals; anything else is a defect of ours and leaves as itself.
    if (!(error instanceof QueryError)) throw error;
    return { kind: "operations", operations: [] };
  }
}
