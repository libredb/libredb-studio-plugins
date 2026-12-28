/**
 * The connections a session's runs are read on.
 *
 * A run has one of its own from its command to the end of its reply, so a reply that waits for its reader keeps nobody
 * else's command waiting, and what a run left on its connection meets no other run. A run takes one that is not in use,
 * or opens one in the session's database; where as many as a session may have are in use it waits in line, within its
 * own call's time. A connection is given back once its reply was read to its end, and is closed where that never came.
 * One that is not used closes by itself after a while.
 *
 * None is opened a second time (`redisDriverOptions`), so a connection either is as its last run left it or is closed.
 */
import { CONNECTION_REUSE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import type { DecoderOfConnection, RedisClientHold } from "./client";
import { RefusedBeforeSendError, SESSION_CLOSED } from "./kinds";
import { type ReplyCallbacks, type ReplyDecoder, replyDecoder, type ReplySink } from "./resp";
import { type CallTime, within } from "./time";

/** The most connections a session's runs have at once. */
export const RUN_CONNECTIONS_MAX = 10;

/** How long a connection stays open that no run uses. */
export const RUN_CONNECTION_IDLE_MS = 30_000;

/** What a run may leave open for the next one of its scope: a `MULTI`, or the keys watched for one still to come. */
export type LeftOpen = "MULTI" | "WATCH";

/** The reply a run reads on its connection. */
export interface RunSink extends ReplySink {
  /** A chunk of the connection was read. */
  chunkRead(): void;
}

/** One connection of a session's runs. */
export class RunConnection {
  /** The open client. Set once, as soon as it connected (`RunConnections.take`). */
  hold!: RedisClientHold;
  /** What it read in all. */
  read = 0;
  /** Where the reply that comes next goes; undefined has it gathered whole for the driver's own answer. */
  sink: RunSink | undefined;
  /** What a run left open on it. */
  leftOpen: LeftOpen | undefined;
  private closed = false;
  /** Closes it once no run used it for `RUN_CONNECTION_IDLE_MS`. */
  idle: ReturnType<typeof setTimeout> | undefined;

  /** The driver's reply decoder on this connection. */
  decoder(callbacks: ReplyCallbacks, awaited: () => boolean): ReplyDecoder {
    const decoder = replyDecoder(callbacks, awaited, () => this.sink);
    return {
      write: (chunk) => {
        this.read += chunk.length;
        decoder.write(chunk);
        this.sink?.chunkRead();
      },
    };
  }

  /** Whether a command can be sent on it: neither side closed it. The driver says so only once the socket is gone. */
  get usable(): boolean {
    const { status, stream } = this.hold.client;
    return !this.closed && status === "ready" && stream.writable;
  }

  /** Whether it read so much that it is not used again (`CONNECTION_REUSE_MAX_BYTES`). */
  get spent(): boolean {
    return this.read >= CONNECTION_REUSE_MAX_BYTES;
  }

  /** Closes it, whatever it is still sent: the driver alone would wait for the end of a reply nobody reads. */
  close(): void {
    this.closed = true;
    clearTimeout(this.idle);
    this.hold.client.disconnect();
    this.hold.client.stream.destroy();
  }
}

/** A run that waits for one of the connections in use. */
interface Waiting {
  readonly signal: AbortSignal;
  go(): void;
  refuse(error: Error): void;
}

/** The connections of one session's runs. `open` connects one, within a call, with the decoder it is handed. */
export class RunConnections {
  private closed = false;
  /** How many more runs may have a connection. A connection kept for its scope counts as one in use. */
  private free = RUN_CONNECTIONS_MAX;
  private readonly line = new Set<Waiting>();
  private readonly inUse = new Set<RunConnection>();
  /** The connections no run uses, the one used last at the end. */
  private readonly unused: RunConnection[] = [];
  /** The connections with something left open, by the scope that opened it. */
  private readonly held = new Map<string, RunConnection>();

  constructor(private readonly open: (decoder: DecoderOfConnection, call: CallTime) => Promise<RedisClientHold>) {}

  /** A connection for one run of `scope`: the one it left something open on, one that is not in use, or a new one. */
  async take(scope: string | undefined, call: CallTime): Promise<RunConnection> {
    const kept = this.takeHeld(scope);
    if (kept !== undefined) return kept;
    await this.turn(call);
    for (let last = this.unused.pop(); last !== undefined; last = this.unused.pop()) {
      clearTimeout(last.idle);
      if (last.usable) {
        this.inUse.add(last);
        return last;
      }
    }
    const connection = new RunConnection();
    try {
      connection.hold = await this.open((callbacks, awaited) => connection.decoder(callbacks, awaited), call);
      if (this.closed) {
        connection.close();
        throw new RefusedBeforeSendError(SESSION_CLOSED);
      }
    } catch (error) {
      this.next();
      throw error;
    }
    this.inUse.add(connection);
    return connection;
  }

  /** The connection `scope` left something open on, which is in use from then on. */
  takeHeld(scope: string | undefined): RunConnection | undefined {
    const kept = scope === undefined ? undefined : this.held.get(scope);
    if (scope === undefined || kept === undefined) return undefined;
    this.held.delete(scope);
    this.inUse.add(kept);
    return kept;
  }

  /**
   * Takes back the connection of a run of `scope`, whose reply ended or that was closed. One with something left open
   * is kept for the scope, which ends that (`endRedisScope`); without a scope nobody would, and it is closed.
   */
  giveBack(connection: RunConnection, scope: string | undefined): void {
    this.inUse.delete(connection);
    connection.sink = undefined;
    if (connection.leftOpen !== undefined && scope !== undefined && !this.closed && !this.held.has(scope)) {
      this.held.set(scope, connection);
      return;
    }
    if (this.closed || connection.leftOpen !== undefined || connection.spent || !connection.usable) {
      connection.close();
    } else {
      this.unused.push(connection);
      connection.idle = setTimeout(() => {
        this.unused.splice(this.unused.indexOf(connection), 1);
        connection.close();
      }, RUN_CONNECTION_IDLE_MS);
    }
    this.next();
  }

  /** Closes every connection, and refuses the runs that wait for one. */
  close(): void {
    this.closed = true;
    for (const connection of [...this.inUse, ...this.unused.splice(0), ...this.held.values()]) connection.close();
    this.held.clear();
    for (const { refuse } of this.line) refuse(new RefusedBeforeSendError(SESSION_CLOSED));
    this.line.clear();
  }

  /** Waits until this run may have a connection. */
  private async turn(call: CallTime): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return;
    }
    let waiting!: Waiting;
    const given = new Promise<void>((go, refuse) => {
      waiting = { signal: call.signal, go, refuse };
      this.line.add(waiting);
    });
    try {
      await within(call, "connect", () => given);
    } finally {
      this.line.delete(waiting);
    }
  }

  /**
   * Lets the run that waited longest have the connection another is done with. One that was stopped may still stand in
   * line, for it leaves only once its wait has ended, and is passed over.
   */
  private next(): void {
    for (const first of this.line) {
      this.line.delete(first);
      if (!first.signal.aborted) return first.go();
    }
    this.free += 1;
  }
}
