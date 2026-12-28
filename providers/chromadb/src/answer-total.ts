/**
 * The bound over all the answers of one call. The client bounds each answer, and a call for the tree or a panel asks
 * for as many as the server names databases and collections, so their sum is bounded here.
 */
import type { Send } from "./client";
import { ChromadbError } from "./errors";

/** As many as one answer may have, so that no call of many answers holds more than a call of one. */
const MAX_TOTAL_MIB = 32;

const TOO_LARGE = `The answers to this call are larger than ${MAX_TOTAL_MIB} MiB together, the most one call may take.`;

/** `send` for one call, which ends with the answer that passes the bound. */
export function withinTotal(send: Send): Send {
  let total = 0;
  return async (request) => {
    const answer = await send(request);
    total += answer.bytes;
    if (total > MAX_TOTAL_MIB * 1_048_576) throw new ChromadbError("byte-budget-refusal", TOO_LARGE);
    return answer;
  };
}
