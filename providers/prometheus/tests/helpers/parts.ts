/**
 * An answer a test holds whole, handed over in parts as the session's sender hands one over (`send.ts`'s
 * `InboundParts`): in pieces of a few bytes, so a name, a number and a character of several bytes are cut somewhere.
 */
import type { TextAnswerInParts } from "@libredb/provider-sdk/net";
import type { InboundParts, InboundResponse, SendInParts, SendRequest } from "../../src/send";

const PART_BYTES = 61;

/** `answer` with its body in parts of `size` bytes, a very large one in a thousand of them. */
export function inParts(answer: InboundResponse, size?: number): InboundParts {
  const body = Buffer.from(answer.body, "utf8");
  const partBytes = size ?? Math.max(PART_BYTES, Math.ceil(body.length / 1000));
  let at = 0;
  return {
    status: answer.status,
    contentType: answer.contentType,
    read: async () => {
      const part = body.subarray(at, at + partBytes);
      at += part.length;
      return part.length === 0 ? null : part;
    },
    close: () => {},
  };
}

/** A sender in parts over one that answers whole, so a test's requests and answers stay in one place. */
export function sendInPartsOver(send: SendRequest): SendInParts {
  return async (request) => inParts(await send(request));
}

/** The same answer as the SDK's text transport hands one over. */
export function transportParts(answer: InboundResponse): TextAnswerInParts {
  return {
    ...inParts(answer),
    retryAfter: null,
    rest: () => Promise.reject(new Error("the sender reads an answer in parts to its end")),
  };
}
