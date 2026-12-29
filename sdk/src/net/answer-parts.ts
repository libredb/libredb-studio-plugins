/**
 * The body of an answer, read from its connection as the caller asks for it, so a large one never stands in memory
 * whole. What nobody asked for waits: the runtime holds what one read of the socket brought and its stream's buffer,
 * the kernel what the connection's receive buffer takes, and then the server stops writing.
 *
 * The request keeps its socket slot until the body ended, was closed or failed. Its signal and the transport's close()
 * hold all that time, so a deadline also passes while nobody reads.
 */
import type { ClientRequest, IncomingMessage } from "node:http";
import { CONNECTION_REUSE_MAX_BYTES } from "../calls/reading";
import { answerBytes } from "./answer-bytes";
import { isPositiveInteger, type TransportFailures, tooLarge } from "./failures";
import { type Exchange, INVALID_MAX_RESPONSE_BYTES } from "./transport-core";

const CLOSED_ANSWER = "The answer was closed, so no more of it is read";
const READ_TWICE = "The answer is being read already, and it is read one part after the other";

/** The body of an answer that is read a part at a time. */
export interface AnswerParts {
  /**
   * The bytes that follow the ones read before, at least one, as many as the connection had, or null once the body
   * ended. It fails with what ended the request otherwise, as `request` would, and so does every call after that: at
   * once where this side stopped it, and after the bytes that had come where the connection failed, since the server's
   * last words may be in them. One call at a time: another one is refused while a call waits.
   */
  read(): Promise<Buffer | null>;
  /**
   * What is left of the body as one text, decoded as UTF-8, for an answer that has to be read whole, as an error is.
   * One of more than `maxBytes` fails as an answer past `maxResponseBytes` does.
   */
  rest(maxBytes: number): Promise<string>;
  /**
   * Lets go of the answer: no more of it is read, and its connection is closed where the body had not ended. Every
   * answer is closed or read to its end, since it holds one of the connection's sockets until then.
   */
  close(): void;
}

/**
 * Answers the caller of `pending` with `head` and the body of `answer` in parts. A connection that read more than
 * `CONNECTION_REUSE_MAX_BYTES` is closed at the end of the body: the kernel has grown its receive buffer, and a later
 * answer that waits there would fill it.
 */
export function handOverInParts<Head extends object>(
  failures: TransportFailures,
  head: Head,
  answer: IncomingMessage,
  outgoing: ClientRequest,
  pending: Exchange<Head & AnswerParts>,
): void {
  let received = 0;
  let ended = false;
  let failure: Error | undefined;
  /** Whether what had come is answered no more: this side stopped the request, or let go of the answer. */
  let dropped = false;
  /** The read that found nothing yet, tried again once the stream says more. */
  let waiting: (() => void) | undefined;
  const again = (): void => {
    const take = waiting;
    waiting = undefined;
    take?.();
  };
  const failed = (error: Error, ofConnection: boolean): void => {
    failure = error;
    if (!ofConnection) dropped = true;
    again();
  };
  const read = (): Promise<Buffer | null> =>
    new Promise((resolve, reject) => {
      if (waiting !== undefined) throw failures.refusal(READ_TWICE);
      const take = (): void => {
        const part = dropped ? null : (answer.read() as Buffer | null);
        if (part !== null) {
          received += part.length;
          resolve(part);
        } else if (failure !== undefined) reject(failure);
        else if (ended) resolve(null);
        else waiting = take;
      };
      take();
    });
  const handed: Head & AnswerParts = {
    ...head,
    read,
    async rest(maxBytes) {
      if (!isPositiveInteger(maxBytes)) throw failures.refusal(INVALID_MAX_RESPONSE_BYTES);
      const held = answerBytes();
      let bytes = 0;
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as `read` asks.
      for (let part = await read(); part !== null; part = await read()) {
        bytes += part.length;
        if (bytes > maxBytes) {
          const past = tooLarge(failures, maxBytes);
          pending.fail(past);
          throw past;
        }
        held.add(part);
      }
      return held.bytes().toString("utf8");
    },
    close() {
      dropped = true;
      // Settled first and destroyed second, as an answer cut by the byte transport is; false once the body ended.
      if (!pending.resolveCut(handed, outgoing)) return;
      answer.destroy();
      outgoing.destroy();
      failed(failures.failure("aborted", CLOSED_ANSWER), false);
    },
  };
  answer.on("readable", again);
  answer.on("end", () => {
    pending.ended();
    ended = pending.resolve(handed, received > CONNECTION_REUSE_MAX_BYTES);
    again();
  });
  pending.handOver(handed, failed);
}
