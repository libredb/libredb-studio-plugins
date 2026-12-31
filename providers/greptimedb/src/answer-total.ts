/**
 * The bound over all the answers of one call. The client bounds each answer, and a call for the tree asks for one of
 * each table, so their sum is bounded here.
 */
import type { Send } from "./client";
import { GreptimedbError } from "./errors";

/** Twice what one answer may have (client.ts). */
const MAX_TOTAL_MIB = 32;

const TOO_LARGE = `The answers to this call are larger than ${MAX_TOTAL_MIB} MiB together, the most one call may take.`;

/** The failure of a call whose answers pass the bound together, for a call that has read a part of what it answers. */
export class TotalPassedError extends GreptimedbError {
  constructor() {
    super("byte-budget-refusal", TOO_LARGE);
  }
}

/** `send` for one call, which ends with the answer that passes the bound. */
export function withinTotal(send: Send): Send {
  let total = 0;
  return async (request) => {
    const answer = await send(request);
    total += answer.bytes;
    if (total > MAX_TOTAL_MIB * 1_048_576) throw new TotalPassedError();
    return answer;
  };
}
