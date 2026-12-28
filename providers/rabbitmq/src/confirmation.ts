/**
 * rabbitread's confirmation reader, for the function table's slot `/statementLanguageData/confirmation/function`:
 * Studio calls it on its server with the statement and, where it tells it, the connection, and its answer is the gate's
 * whole answer (`decidesAlone`).
 *
 * It reads the text with the parser the console runs (`parseEditorRequest`), so what asks and what runs are one parse:
 * a peek names its one operation, and every other request names none, since a read changes nothing. Told a connection
 * that does not allow a peek, it refuses the peek with the run's own sentence (`refusePeek`) in place of asking about
 * one that cannot run.
 *
 * A text the parser refuses is refused here with the parser's sentence: Studio's route for scripts splits a text at
 * each semicolon after this answer and runs the parts, so a text of two peeks that asked nothing here would be peeked
 * at twice unasked.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { RefusedBeforeSendError } from "./errors";
import { peekStanceOf, refusePeek } from "./peek-policy";
import { parseEditorRequest } from "./request";

/** The one operation asked about, as the manifest declares it. */
const PEEK = "peek";

export function rabbitmqConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  try {
    if (!("peek" in parseEditorRequest(text))) return { kind: "operations", operations: [] };
    const sentence = connection === undefined ? undefined : refusePeek(peekStanceOf(connection));
    return sentence === undefined ? { kind: "operations", operations: [PEEK] } : { kind: "refusal", sentence };
  } catch (error) {
    // The parser throws only its own refusals; anything else is a defect of ours and leaves as itself.
    if (!(error instanceof RefusedBeforeSendError)) throw error;
    return { kind: "refusal", sentence: error.message };
  }
}
