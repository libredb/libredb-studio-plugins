/**
 * One socket to a process of the broker and the answers on it, one request at a time: a second waits until the first is
 * answered.
 *
 * The bytes are read as they come into one buffer for each answer, whose size its header states and which is refused
 * past its bound before its bytes are kept. Bytes nobody asked for end the connection, so nothing is read out of its
 * turn. A request that is stopped while it waits for its turn was never sent, and leaves the connection to the others.
 * One that is stopped while it is out closes the socket; that ends no statement on the server, so whoever sends a
 * statement passes no signal for it and stops it another way.
 */
import { type Answer, decodeAnswer, encodeRequest, FIRST_STATE, HEADER_BYTES } from "./codec";
import type { Dialled } from "./dial";
import { answerTooLarge, ConnectionLostError, MalformedError, stopped } from "./errors";
import { unlessStopped } from "./pause";

/** The most one answer of the server may be. */
export const ANSWER_MAX_BYTES = 32 * 1024 * 1024;
/** How long the server has to answer the end of a connection. */
const LEAVE_TIMEOUT_MS = 2_000;

/** Reads one answer from the chunks of the socket: undefined while it goes on. */
type Collector = (chunk: Buffer) => Buffer | undefined;

/**
 * One answer, whose length its header states. It is kept in one buffer that at most doubles what came: a list of chunks
 * would cost more than its bytes where each chunk is small, and a buffer of the stated size would be taken on the
 * server's word. @throws What `tooLarge` answers, for one past `maxBytes`.
 */
export function collectAnswer({ maxBytes, tooLarge }: AnswerBound): Collector {
  let held = Buffer.alloc(HEADER_BYTES);
  let have = 0;
  let want: number | undefined;
  return (chunk) => {
    const first = want === undefined ? chunk.copy(held, have) : 0;
    have += first;
    if (want === undefined) {
      if (have < HEADER_BYTES) return undefined;
      const rest = held.readInt32BE();
      // Every answer has a number at least.
      if (rest < 4) throw new MalformedError();
      if (rest > maxBytes) throw tooLarge();
      want = HEADER_BYTES + rest;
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

const RESULT_BOUND: AnswerBound = { maxBytes: ANSWER_MAX_BYTES, tooLarge: answerTooLarge };

export class Transport {
  /** Why the socket was closed, once it was. */
  endedBy: unknown;
  /** The port of this side of the socket. */
  readonly localPort: number;
  private readonly socket: Dialled["socket"];
  private waiting: Waiting | undefined;
  /** Settles once every request before the next one was answered. */
  private turn: Promise<unknown> = Promise.resolve();
  /** What the last answer said of the connection, which the next request says again. */
  private state: Buffer = FIRST_STATE;

  constructor({ socket, localPort }: Dialled) {
    this.socket = socket;
    this.localPort = localPort;
    socket.on("data", (chunk) => this.take(chunk));
    socket.on("error", () => this.end(new ConnectionLostError()));
    socket.on("close", () => this.end(new ConnectionLostError()));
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

  /** What the server answers to a request, whose turn it is, whether it is a refusal or not. */
  request(fn: number, args: readonly Buffer[], signal?: AbortSignal): Promise<Answer> {
    return this.send(encodeRequest(fn, args, this.state), signal);
  }

  /** What the server answers to `bytes`. An answer that cannot be read closes the socket. */
  async send(bytes: Buffer, signal?: AbortSignal, bound = RESULT_BOUND): Promise<Answer> {
    const answer = await this.exchange(bytes, collectAnswer(bound), signal);
    this.state = Buffer.from(answer.subarray(HEADER_BYTES - this.state.length, HEADER_BYTES));
    try {
      return decodeAnswer(answer.subarray(HEADER_BYTES));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Says goodbye with `fn` where nothing is asked, and closes the socket. It never fails. */
  async leave(fn: number): Promise<void> {
    if (this.waiting === undefined && !this.closed) {
      try {
        const signal = AbortSignal.timeout(LEAVE_TIMEOUT_MS);
        await this.inTurn(signal, () => this.request(fn, [], signal));
      } catch {
        // The process ends the session with its socket too.
      }
    }
    this.close();
  }

  close(error: unknown = new ConnectionLostError()): void {
    this.end(error);
  }

  private exchange(request: Buffer, collector: Collector, signal: AbortSignal | undefined): Promise<Buffer> {
    if (this.closed) throw new ConnectionLostError();
    if (signal?.aborted === true) throw stopped(signal);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        if (signal !== undefined) this.end(stopped(signal));
      };
      const settle = (): void => signal?.removeEventListener("abort", onAbort);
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
      signal?.addEventListener("abort", onAbort, { once: true });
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
