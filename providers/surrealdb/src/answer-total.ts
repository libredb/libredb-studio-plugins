/**
 * The bound over all the answers of one call. The client bounds each answer, and a call for the tree may ask for several,
 * so their sum is bounded here.
 */
import { SurrealdbError } from "./errors";
import type { Send } from "./grpc-client";

/** Twice what one answer may have (grpc-client.ts). */
const MAX_TOTAL_MIB = 32;

const TOO_LARGE = `The answers to this call are larger than ${MAX_TOTAL_MIB} MiB together, the most one call may take.`;

/** `send` for one call, which ends with the answer that passes the bound. */
export function withinTotal(send: Send): Send {
  let total = 0;
  return async (request, part) => {
    const answer = await send(request, part);
    total += answer.bytes;
    if (total > MAX_TOTAL_MIB * 1_048_576) throw new SurrealdbError("byte-budget-refusal", TOO_LARGE);
    return answer;
  };
}
