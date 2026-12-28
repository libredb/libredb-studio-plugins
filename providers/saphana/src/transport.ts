/**
 * One socket to the server and the packets on it, one request at a time: a second waits until the first is answered.
 *
 * The bytes are read as they come into one buffer for each answer, whose size its header states and which is refused
 * past its bound before its bytes are kept. A request that is stopped while it is out closes the socket, which is what
 * makes the server end the statement and roll it back, so nothing is read out of its turn. One that is stopped while it
 * waits for its turn was never sent, and leaves the connection to the others. Bytes nobody asked for end the connection.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  type Answer,
  decodeAnswer,
  encodeRequest,
  MESSAGE,
  PACKET_HEADER_BYTES,
  type Request,
  restOfPacket,
} from "./codec";
import type { HanaEndpoint } from "./connection-options";
import { dial, type HanaSocket } from "./dial";
import {
  answerTooLarge,
  CLOSED_AT_START,
  connectionError,
  ConnectionLostError,
  MalformedError,
  NO_ANSWER,
  stopped,
} from "./errors";
import { unlessStopped } from "./pause";

/** The most one answer of the server may be. */
export const MESSAGE_MAX_BYTES = 32 * 1024 * 1024;
/** How long the server has to answer a step of the opening. */
export const LOGIN_TIMEOUT_MS = 8_000;
/** How long the server has to answer the end of a connection. */
const LEAVE_TIMEOUT_MS = 2_000;

/** The versions of the program and the protocol the client speaks, which is the first thing on a connection. */
const GREETING = Buffer.from([0xff, 0xff, 0xff, 0xff, 4, 20, 0, 4, 1, 0, 0, 1, 1, 1]);
const GREETING_ANSWER_BYTES = 8;

/** Reads one answer from the chunks of the socket: undefined while it goes on. */
type Collector = (chunk: Buffer) => Buffer | undefined;

/**
 * Reads `headBytes` bytes, then as many as `restBytes` reads from them, and answers all of them. They are kept in one
 * buffer that at most doubles what came: a list of chunks would cost more than its bytes where each chunk is small, and
 * a buffer of the stated size would be taken on the server's word.
 */
function collect(headBytes: number, restBytes: (head: Buffer) => number): Collector {
  let held = Buffer.alloc(headBytes);
  let have = 0;
  let want: number | undefined;
  return (chunk) => {
    const first = want === undefined ? chunk.copy(held, have) : 0;
    have += first;
    if (want === undefined) {
      if (have < headBytes) return undefined;
      want = headBytes + restBytes(held);
    }
    const before = have;
    have += chunk.length - first;
    if (have > want) throw new MalformedError();
    if (have > held.length) {
      const grown = Buffer.allocUnsafe(Math.min(want, Math.max(have, held.length * 2)));
      held.copy(grown, 0, 0, before);
      held = grown;
    }
    chunk.copy(held, before, first);
    return have === want ? held : undefined;
  };
}

/** One packet. @throws What `tooLarge` answers, for one past `maxBytes`. */
export function collectPacket(maxBytes: number, tooLarge: () => Error): Collector {
  return collect(PACKET_HEADER_BYTES, (header) => {
    const rest = restOfPacket(header);
    if (PACKET_HEADER_BYTES + rest > maxBytes) throw tooLarge();
    return rest;
  });
}

/** What waits for the socket's next bytes. */
interface Waiting {
  readonly collector: Collector;
  resolve(answer: Buffer): void;
  reject(error: unknown): void;
}

/** How an answer is bounded. */
export interface AnswerBound {
  readonly maxBytes: number;
  readonly tooLarge: () => Error;
}

const RESULT_BOUND: AnswerBound = { maxBytes: MESSAGE_MAX_BYTES, tooLarge: answerTooLarge };

/** Runs `work` under the time one step of the opening may take. */
export async function timed<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const time = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
  try {
    return await work(AbortSignal.any([signal, time]));
  } catch (error) {
    if (time.aborted && !signal.aborted) throw connectionError(NO_ANSWER);
    throw error instanceof ConnectionLostError ? new ConnectionLostError(CLOSED_AT_START) : error;
  }
}

export class Transport {
  /** Why the socket was closed, once it was. */
  endedBy: unknown;
  private waiting: Waiting | undefined;
  /** Settles once every request before the next one was answered. */
  private turn: Promise<unknown> = Promise.resolve();
  private sessionId = BigInt(0);
  private packets = 0;

  private constructor(private readonly socket: HanaSocket) {
    socket.on("data", (chunk) => this.take(chunk));
    socket.on("error", () => this.end(new ConnectionLostError()));
    socket.on("close", () => this.end(new ConnectionLostError()));
  }

  /** A connection to `port` of the endpoint's host whose greeting was answered. */
  static async open(
    endpoint: HanaEndpoint,
    port: number,
    egress: SocketEgress | undefined,
    signal: AbortSignal,
  ): Promise<Transport> {
    const transport = new Transport(await dial(endpoint, port, egress, signal));
    try {
      const greeting = collect(GREETING_ANSWER_BYTES, () => 0);
      await timed(signal, (each) => transport.exchange(GREETING, greeting, each));
      return transport;
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  get closed(): boolean {
    return this.endedBy !== undefined;
  }

  /** Runs `work` once everything asked before it is through. Stopped while it waits, it is never begun, as `why` says. */
  inTurn<T>(signal: AbortSignal, work: () => Promise<T>, why = stopped): Promise<T> {
    const before = this.turn;
    const done = unlessStopped(before, signal, why).then(work);
    // One that was stopped while it waited is over before those in front of it are.
    this.turn = Promise.allSettled([before, done]).then(() => {});
    return done;
  }

  /** What the server answers to `request`, whose turn it is, whether it is a failure or not. */
  async send(request: Request, signal: AbortSignal, bound = RESULT_BOUND): Promise<Answer> {
    const packet = encodeRequest(request, this.sessionId, this.packets++);
    const bytes = await this.exchange(packet, collectPacket(bound.maxBytes, bound.tooLarge), signal);
    try {
      const decoded = decodeAnswer(bytes);
      this.sessionId = decoded.sessionId;
      return decoded;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Says goodbye where nothing is asked, and closes the socket. It never fails. */
  async leave(): Promise<void> {
    if (this.waiting === undefined && !this.closed) {
      try {
        const signal = AbortSignal.timeout(LEAVE_TIMEOUT_MS);
        await this.inTurn(signal, () => this.send({ type: MESSAGE.disconnect, parts: [] }, signal));
      } catch {
        // The server ends the session with its socket too.
      }
    }
    this.close();
  }

  close(): void {
    this.end(new ConnectionLostError());
  }

  private exchange(request: Buffer, collector: Collector, signal: AbortSignal): Promise<Buffer> {
    if (this.closed) throw new ConnectionLostError();
    if (signal.aborted) throw stopped(signal);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => this.end(stopped(signal));
      const settle = (): void => signal.removeEventListener("abort", onAbort);
      this.waiting = {
        collector,
        resolve(answer) {
          settle();
          resolve(answer);
        },
        reject(error) {
          settle();
          reject(error);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.socket.write(request);
    });
  }

  private take(chunk: Buffer): void {
    if (this.closed) return;
    const { waiting } = this;
    if (waiting === undefined) return this.end(new MalformedError());
    try {
      const answer = waiting.collector(chunk);
      if (answer === undefined) return;
      this.waiting = undefined;
      waiting.resolve(answer);
    } catch (error) {
      this.end(error);
    }
  }

  /** Closes the socket; `error` is the answer to the request that waits. */
  private end(error: unknown): void {
    if (this.closed) return;
    this.endedBy = error;
    const { waiting } = this;
    this.waiting = undefined;
    this.socket.destroy();
    waiting?.reject(error);
  }
}
