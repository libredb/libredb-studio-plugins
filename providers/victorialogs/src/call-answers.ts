/**
 * What holds for all the answers of a call for the tree, a panel or the health. None of them allows an answer of a
 * part of the storage, so one that says it is such an answer fails the call: a list would miss names without a word.
 */
import type { Send } from "./client";
import { VictoriaLogsError } from "./errors";

const PARTIAL = "Part of the server's storage did not answer. Try again.";

/** `send` for one call, which ends with an answer that is not whole. */
export function wholeAnswers(send: Send): Send {
  return async (request) => {
    const answer = await send(request);
    if (answer.partial === true) throw new VictoriaLogsError("database", PARTIAL);
    return answer;
  };
}
