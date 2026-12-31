/**
 * The messages of one connection: a length in front of each, and a number in each answer that says which request it is
 * the answer to. Requests may overlap, which a stop stands on. An answer nobody asked for, a length no answer has and
 * bytes of another protocol end the connection, and so does what comes behind them: nothing after it can be placed.
 *
 * A long request goes out in pieces, and its last piece only once those before it have left this process. Until then the
 * server has no whole request, so one that is given up is certain not to be carried out.
 */
import { ByteQueue } from "./byte-queue";
import { Reader } from "./codec";
import type { DialedSocket } from "./dial";
import { ConnectionLostError, connectionError, IgniteError, NOT_IGNITE, unreadable } from "./errors";

const MIB = 1_048_576;
/** The most of one answer. */
const MAX_MESSAGE_MIB = 64;
/** The most of the answer to the first message. */
const MAX_GREETING_BYTES = 65_536;
/** The number and the flags every answer has. */
const HEAD_BYTES = 10;
/** What is handed to the socket at once. */
const PIECE_BYTES = 65_536;

const FAILED = 1;
const CLUSTER_CHANGED = 2;

/** An answer that is a refusal. */
export interface ServerFailure {
  readonly status: number;
  readonly message: string;
}

export interface Transport {
  /** Sends the first message and answers what came back, whose form is its own. */
  greet(message: Buffer): Promise<Reader>;
  /** Sends the request `write` makes under a number of its own; `sent` is called once all of it is handed over. */
  ask(write: (id: bigint) => Buffer, sent?: () => void): Promise<Reader | ServerFailure>;
  /** Ends the connection; everything that waits is answered `reason`. */
  end(reason: IgniteError): void;
}

interface Waiting {
  readonly resolve: (answer: Reader) => void;
  readonly reject: (reason: IgniteError) => void;
}

function tooLarge(length: number): IgniteError {
  return new IgniteError(
    "query",
    `One part of the result has ${Math.ceil(length / MIB).toLocaleString("en-US")} MB, more than the ${MAX_MESSAGE_MIB} MB this package takes at a time. Name fewer columns, or cut long ones with SUBSTRING.`,
  );
}

/** The body of an answer behind its number, or the refusal it is. */
function answerOf(reader: Reader): Reader | ServerFailure {
  const flags = reader.u16();
  if ((flags & ~(FAILED | CLUSTER_CHANGED)) !== 0) throw unreadable();
  if ((flags & CLUSTER_CHANGED) !== 0) reader.skip(12);
  if ((flags & FAILED) === 0) return reader;
  const status = reader.i32();
  const message = reader.text() ?? "";
  reader.end();
  return { status, message };
}

export function createTransport(socket: DialedSocket): Transport {
  const queue = new ByteQueue();
  const waiting = new Map<bigint, Waiting>();
  let greeting: Waiting | undefined;
  let greeted = false;
  let requests = BigInt(0);
  let over: IgniteError | undefined;

  const end = (reason: IgniteError): void => {
    if (over !== undefined) return;
    over = reason;
    socket.destroy();
    const all = [...waiting.values(), ...(greeting === undefined ? [] : [greeting])];
    waiting.clear();
    greeting = undefined;
    for (const { reject } of all) reject(reason);
  };

  /** Takes one whole message from the queue, or answers false where there is none yet. */
  const takeOne = (): boolean => {
    if (queue.length < 4) return false;
    const length = queue.peek(4).readInt32LE(0);
    if (!greeted) {
      if (length < 1 || length > MAX_GREETING_BYTES) throw connectionError(NOT_IGNITE);
    } else if (length < HEAD_BYTES) throw unreadable();
    else if (length > MAX_MESSAGE_MIB * MIB) throw tooLarge(length);
    if (queue.length < 4 + length) return false;
    queue.take(4);
    const reader = new Reader(queue.take(length));
    if (!greeted) {
      if (greeting === undefined) throw unreadable();
      greeted = true;
      greeting.resolve(reader);
      greeting = undefined;
      return true;
    }
    const id = reader.i64();
    const asked = waiting.get(id);
    if (asked === undefined) throw unreadable();
    waiting.delete(id);
    asked.resolve(reader);
    return true;
  };

  const take = (chunk: Buffer): void => {
    if (over !== undefined) return;
    queue.push(chunk);
    try {
      for (let more = true; more;) more = takeOne();
    } catch (error) {
      end(error as IgniteError);
    }
  };

  /** Hands a message over, its last piece behind all others. */
  const send = (message: Buffer, sent?: () => void): void => {
    const next = (from: number): void => {
      if (over !== undefined) return;
      const to = from + PIECE_BYTES;
      if (to < message.length) {
        socket.write(message.subarray(from, to), () => next(to));
        return;
      }
      sent?.();
      socket.write(message.subarray(from));
    };
    next(0);
  };

  socket.on("data", take);
  socket.on("error", (error) => {
    const { code } = error as { code?: unknown };
    end(new ConnectionLostError(typeof code === "string" ? code : undefined));
  });
  socket.on("close", () => end(new ConnectionLostError()));

  return {
    greet: (message) =>
      new Promise((resolve, reject) => {
        if (over !== undefined) return reject(over);
        greeting = { resolve, reject };
        send(message);
      }),
    async ask(write, sent) {
      const answer = await new Promise<Reader>((resolve, reject) => {
        if (over !== undefined) return reject(over);
        requests += BigInt(1);
        waiting.set(requests, { resolve, reject });
        send(write(requests), sent);
      });
      try {
        return answerOf(answer);
      } catch (error) {
        end(error as IgniteError);
        throw error;
      }
    },
    end,
  };
}
