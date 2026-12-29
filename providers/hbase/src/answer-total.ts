/**
 * The bound over all the answers of one call that are held together. The client bounds each answer, and a call may ask
 * for many, so their sum is bounded here, in bytes and in values. The parts of a scan are let go of as they are read, so
 * they are not counted together.
 */
import type { Send } from "./client";
import { TotalReached } from "./errors";

export interface Total {
  readonly mib: number;
  readonly parts: number;
}

const CALL_TOTAL: Total = Object.freeze({ mib: 64, parts: 2_000_000 });

/** `send` for one call, which ends with the answer that passes the bound. */
export function withinTotal(send: Send, most: Total = CALL_TOTAL): Send {
  let bytes = 0;
  let parts = 0;
  return async (request) => {
    const answer = await send(request);
    bytes += answer.bytes;
    parts += answer.parts;
    if (bytes > most.mib * 1_048_576) {
      throw new TotalReached(
        `The answers to this call are larger than ${most.mib} MiB together, the most it may take.`,
      );
    }
    if (parts > most.parts) {
      const count = most.parts.toLocaleString("en-US");
      throw new TotalReached(`The answers to this call hold more than ${count} values together, the most it may take.`);
    }
    return answer;
  };
}
