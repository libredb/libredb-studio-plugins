/**
 * The bound over all the answers of one call. The client bounds each answer, and a walk of the tree asks for as many as
 * a source has folders, so their sum is bounded here.
 */
import type { Send } from "./client";
import { DremioError } from "./errors";

const MAX_TOTAL_MIB = 256;

const TOO_LARGE = `The answers to this call are larger than ${MAX_TOTAL_MIB} MiB together, the most one call may take.`;

/** `send` for one call, which ends with the answer that passes the bound. */
export function withinTotal(send: Send): Send {
  let total = 0;
  return async (request) => {
    const answer = await send(request);
    total += answer.bytes;
    if (total > MAX_TOTAL_MIB * 1_048_576) throw new DremioError("byte-budget-refusal", TOO_LARGE);
    return answer;
  };
}
