/**
 * The only module that sends what a call asks for. It takes a request of the closed table by its name (requests.ts),
 * and on a read-only connection it refuses each one the table marks as a write. The editor's gate (write-policy.ts)
 * stands before this one, so a user meets that; this one holds whatever asks.
 *
 * A session has one connection. It is dialled when it is first needed and again after it ended, always to the address
 * of the connection and through the same steps. No request is sent twice: one that was out as its connection ended is
 * told as such, and a write that left is told by what is known of it.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  askState,
  type Budget,
  CLOSED,
  type Connection,
  type Exchange,
  openConnection,
  type OpenTimes,
  Unanswered,
} from "./connection";
import type { ConnectionOptions } from "./connection-options";
import { egressLookup } from "./egress";
import { connectionError, noAnswerIn, ReplyCode, stopped, tooLarge, ZookeeperError } from "./errors";
import { requestRefusal } from "./refusals";
import { type Answers, type NodeRead, type NodeRequest, type NodeWrite, ZOOKEEPER_REQUESTS } from "./requests";
import { readState, reasonOf, type ServerState } from "./word";

const MIB = 1_048_576;

/** The most the answers of one call may have together. */
export interface CallBounds {
  readonly mib: number;
  readonly values: number;
}

/** A run of the editor lets its rows go as they are read, so it may read more than a call that holds its answer. */
export const EDITOR_BOUNDS: CallBounds = Object.freeze({ mib: 256, values: Number.POSITIVE_INFINITY });
export const CALL_BOUNDS: CallBounds = Object.freeze({ mib: 64, values: 2_000_000 });

/** How long the end of a write that left is waited for once nobody waits for the write. */
const WRITE_END_MS = 2_000;
/** Above this size the end of a connection may be the server's bound on a request. */
const LARGE_WRITE = 900_000;

const NOT_SENT = "Nothing was sent.";
const MAYBE = "The write may have been carried out: read the node before you send it again.";
const TOO_LARGE_WRITE =
  "The server closed the connection. The value may be larger than it takes (jute.maxbuffer, 1 MiB by default).";

/** The requests of one call. */
export interface Reader {
  read<R extends NodeRead>(request: R): Promise<Answers[R["name"]]>;
  /** Sends a write once, and tells what became of it where the call ends before its answer. */
  write<W extends NodeWrite>(request: W): Promise<Answers[W["name"]]>;
  /** What the server says of itself, without a member it does not state. */
  state(): Promise<ServerState>;
  /** How long the server keeps the session without a word, in milliseconds. */
  sessionTimeout(): Promise<number>;
}

export interface Client {
  /** The requests of one call, which end with `signal` and each within what `timeoutMs` answers as it is sent. */
  reader(signal: AbortSignal, timeoutMs: () => number, bounds?: CallBounds): Reader;
  close(): Promise<void>;
}

/** How long a request waits, and what stops it before that. */
interface Wait {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/** The end of a wait that came before what was waited for. */
class Over extends Error {
  constructor(readonly reason: ZookeeperError) {
    super(reason.message);
  }
}

/** `promise`, or an `Over` where the wait ends first. */
function within<T>(promise: Promise<T>, { signal, timeoutMs }: Wait): Promise<T> {
  return new Promise((resolve, reject) => {
    const done = (settle: () => void): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => done(() => reject(new Over(stopped(signal))));
    const timer = setTimeout(() => done(() => reject(new Over(noAnswerIn(timeoutMs)))), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => done(() => resolve(value)),
      (error: unknown) => done(() => reject(error)),
    );
    if (signal.aborted) onAbort();
  });
}

const unwrapped = (error: unknown): unknown => (error instanceof Over ? error.reason : error);

/** The end of a write nobody waits for any more, which is waited for a little since it is known soon. */
async function toldEnd(exchange: Exchange<unknown>, reason: ZookeeperError): Promise<ZookeeperError> {
  const told = (what: string): ZookeeperError =>
    new ZookeeperError(
      reason.kind,
      `${reason.kind === "timeout" ? "The run took too long and was stopped" : "The run was stopped"}${what}`,
    );
  if (!exchange.left) {
    exchange.forget();
    return told(`. ${NOT_SENT}`);
  }
  try {
    await within(exchange.answer, { signal: new AbortController().signal, timeoutMs: WRITE_END_MS });
    return told(", and the write was carried out.");
  } catch (error) {
    exchange.forget();
    return error instanceof ReplyCode ? told(", and the server refused the write.") : told(`. ${MAYBE}`);
  }
}

export function createClient(
  options: ConnectionOptions,
  egress: SocketEgress | undefined,
  readOnly: boolean,
  times: OpenTimes = {},
): Client {
  const closing = new AbortController();
  let connection: Connection | undefined;
  let dialling: Promise<Connection> | undefined;

  const lookup = () => egressLookup(egress, options.host);

  async function dial(): Promise<Connection> {
    try {
      return await openConnection(options, lookup(), closing.signal, times);
    } catch (error) {
      if (!(error instanceof Unanswered)) throw error;
      throw connectionError(reasonOf(await askState(options, lookup(), closing.signal)));
    }
  }

  /** The connection, which every call that comes while it is dialled waits for in its own time. */
  async function connected(wait: Wait): Promise<Connection> {
    if (closing.signal.aborted) throw connectionError("The connection was closed.");
    if (connection?.open === true) return connection;
    // A call that is over dials nothing, since nobody would wait for how that ends.
    if (wait.signal.aborted) throw new Over(stopped(wait.signal));
    if (wait.timeoutMs <= 0) throw new Over(noAnswerIn(wait.timeoutMs));
    dialling ??= dial().then(
      (made) => {
        dialling = undefined;
        connection = made;
        return made;
      },
      (error: unknown) => {
        dialling = undefined;
        throw error;
      },
    );
    return within(dialling, wait);
  }

  function reader(signal: AbortSignal, timeoutMs: () => number, bounds: CallBounds = CALL_BOUNDS): Reader {
    let received = 0;
    let made = 0;
    const wait = (): Wait => ({ signal, timeoutMs: Math.max(0, timeoutMs()) });
    const budget: Budget = {
      bytes(count) {
        received += count;
        if (received > bounds.mib * MIB) {
          throw tooLarge(`The answers to this call are larger than ${bounds.mib} MiB together.`);
        }
      },
      values(count) {
        made += count;
        if (made > bounds.values) throw tooLarge("The answers to this call hold too many values.");
      },
    };

    async function send<R extends NodeRequest>(request: R, writes: boolean): Promise<Exchange<Answers[R["name"]]>> {
      if (!Object.hasOwn(ZOOKEEPER_REQUESTS, request.name)) throw new Error("This is no request of the table.");
      if (ZOOKEEPER_REQUESTS[request.name].writes !== writes) {
        throw new Error(`The request ${request.name} was asked for as ${writes ? "a write" : "a read"}.`);
      }
      if (writes && readOnly) throw new Error(`The request ${request.name} writes, and the connection is read-only.`);
      const line = await connected(wait());
      if (signal.aborted) throw new Over(stopped(signal));
      return line.send(request, budget);
    }

    return {
      async read(request) {
        let exchange: Exchange<Answers[(typeof request)["name"]]> | undefined;
        try {
          exchange = await send(request, false);
          return await within(exchange.answer, wait());
        } catch (error) {
          exchange?.forget();
          throw error instanceof ReplyCode ? requestRefusal(error.code, request, options.signIn) : unwrapped(error);
        }
      },
      async write(request) {
        const exchange = await send(request, true).catch((error: unknown) => {
          // Whatever ended the dial, no request was handed to a socket yet.
          const why = unwrapped(error);
          throw why instanceof ZookeeperError ? new ZookeeperError(why.kind, `${why.message} ${NOT_SENT}`) : why;
        });
        try {
          return await within(exchange.answer, wait());
        } catch (error) {
          if (error instanceof ReplyCode) throw requestRefusal(error.code, request, options.signIn);
          if (error instanceof Over) throw await toldEnd(exchange, error.reason);
          if (!(error instanceof ZookeeperError)) throw error;
          if (!exchange.left) throw new ZookeeperError(error.kind, `${error.message} ${NOT_SENT}`);
          const size = "data" in request ? (request.data?.length ?? 0) : 0;
          const why = size > LARGE_WRITE && error.message === CLOSED ? TOO_LARGE_WRITE : error.message;
          throw new ZookeeperError(error.kind, `${why} ${MAYBE}`);
        }
      },
      async state() {
        const { signal: over, timeoutMs: left } = wait();
        const asked = askState(options, lookup(), AbortSignal.any([over, closing.signal]));
        const answer = await within(asked, { signal: over, timeoutMs: left }).catch((error: unknown) => {
          throw unwrapped(error);
        });
        return readState(answer, options.secretForms);
      },
      sessionTimeout: async () => {
        const line = await connected(wait()).catch((error: unknown) => {
          throw unwrapped(error);
        });
        return line.timeoutMs;
      },
    };
  }

  return {
    reader,
    async close() {
      closing.abort();
      await connection?.close();
    },
  };
}
