/**
 * The bound over all the answers of one call. The client bounds each answer, and a call may ask for many, so their sum
 * is bounded here, in bytes and in values.
 */
import { type Answer, MAX_ANSWER_MIB, type Send } from "./client";
import { isTooLarge, TotalReached } from "./errors";

export interface Total {
  readonly mib: number;
  readonly parts: number;
}

/** For the editor, whose run may read many parts. */
export const EDITOR_TOTAL: Total = Object.freeze({ mib: 256, parts: 20_000_000 });
/** For every other call. */
export const CALL_TOTAL: Total = Object.freeze({ mib: 64, parts: 2_000_000 });

/**
 * `send` for one call, which ends with the answer that passes the bound. One that was refused as too large was read up
 * to its own bound, so it counts as the largest one.
 */
export function withinTotal(send: Send, most: Total): Send {
  let bytes = 0;
  let parts = 0;
  const count = (size: Pick<Answer, "bytes" | "parts">): void => {
    bytes += size.bytes;
    parts += size.parts;
    if (bytes > most.mib * 1_048_576) {
      throw new TotalReached(
        `The answers to this call are larger than ${most.mib} MiB together, the most it may take.`,
      );
    }
    if (parts > most.parts) {
      const values = most.parts.toLocaleString("en-US");
      throw new TotalReached(
        `The answers to this call hold more than ${values} values together, the most it may take.`,
      );
    }
  };
  return async (request) => {
    let answer: Answer;
    try {
      answer = await send(request);
    } catch (error) {
      if (isTooLarge(error)) count({ bytes: MAX_ANSWER_MIB * 1_048_576, parts: 0 });
      throw error;
    }
    count(answer);
    return answer;
  };
}
