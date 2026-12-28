/**
 * The console's session: the client the package reads through itself, the connections its runs are read on, the one
 * command each run sends, and the end of a `MULTI` a run left open. Ported from Studio's legacy provider
 * (src/lib/db/providers/keyvalue/redis.ts at ee6a8a52f: `connect`, `query`, `endOpenQueryTransaction`, `disconnect`)
 * with its readings and sentences; the record answers the console's calls through these functions and throws their
 * failures through `toThrown`.
 *
 * ONE CLIENT FOR THE PACKAGE'S OWN READS, AND ONE CONNECTION FOR EACH RUN. The tree, the panels, the objects and their
 * edits share one client, whose replies are gathered whole (resp.ts). A run's reply may be of any size and wait for its
 * reader, so a run has a connection of its own while it runs (run-connections.ts, run-reply.ts). Studio holds one
 * session per stored connection, and a run's connection goes to whoever runs next, so a command that would change the
 * connection itself is refused before it is sent (shared-connection.ts).
 *
 * EVERY WAIT IS THE CALL'S. The client is opened within the open's call, and each command waits at most until the
 * call's signal aborts (`within` in time.ts), which it does at the call's deadline or when its caller goes; the legacy
 * provider waited on a command as long as the server took. A command that stopped waiting was still sent and may
 * still run; its answer arrives on the connection in its order and is dropped.
 *
 * OPENED AGAIN IN A LATER CALL. A client the package closed, because the server refused a reconnect's `SELECT` of the
 * session's database (`openRedisClient`), is opened again by the session's next call, within that call's time, as
 * the legacy provider's next request connected again. The commands that waited on the closed client failed with the
 * refusal. A reconnect ioredis makes on its own, after a reset, keeps the open's connect timeout, since the driver
 * reads its options when the client is made; no call waits on it past that call's own deadline.
 */
import type { EndScopeAnswer, ExecuteAnswer } from "@libredb/provider-sdk/calls";
import { type RedisClientHold, type RedisDriver, openRedisClient, redisError } from "./client";
import { readRedisCommandText, readRedisJsonCommand } from "./command-text";
import type { RedisConnectionOptions } from "./connection-options";
import { CancelledError, QueryError, RefusedBeforeSendError, SESSION_CLOSED, TimeoutError } from "./kinds";
import { RunConnections } from "./run-connections";
import { runCommand } from "./run-reply";
import { sharedConnectionRefusal } from "./shared-connection";
import { type CallTime, callTimeMs, within } from "./time";

/** One handle's console session. */
export interface RedisSession {
  readonly driver: RedisDriver;
  readonly options: RedisConnectionOptions;
  /** An agent-mode handle's: a server refusal naming the ACL user is worded without it. */
  readonly agentProfile: boolean;
  /** The connections its runs are read on. */
  readonly runs: RunConnections;
  /** The client the package's own reads run on. */
  hold: RedisClientHold;
  /** The open of a client the package closed, in flight in a call; every call that finds the client closed awaits it. */
  reopening: RedisReopening | undefined;
  /** Set by `closeRedisSession`: every later call is refused before anything is sent. */
  closed: boolean;
}

/** An open of the session's client in flight: the call it runs within, and its outcome. */
interface RedisReopening {
  readonly call: CallTime;
  readonly hold: Promise<RedisClientHold>;
}

/**
 * The server's own words for "you asked me to discard and there is nothing queued".
 *
 * MEASURED on redis 7.4.11 through ioredis 5.11.1: `DISCARD` on a connection with no open `MULTI` answers the error
 * reply "ERR DISCARD without MULTI", and the refusal costs the connection nothing - the very next command runs normally.
 * Under `endRedisScope` it is reached only AFTER the reading said a `MULTI` was open, where it means the server ended
 * it in between.
 */
const NO_TRANSACTION_MARKER = "DISCARD without MULTI";

/**
 * The status reply a Redis server sends INSTEAD of a command's own reply while a `MULTI` is open on that connection.
 *
 * MEASURED on redis 7.4.11 through ioredis 5.11.1: inside a `MULTI`, `SET`, `GET`, `PING` and `CLIENT INFO` all answer
 * this and run nothing, while a second connection is untouched. The substitution is the reading: a command with a known
 * reply of its own answers the question just by being answered (see `endRedisScope`).
 */
const QUEUED_REPLY = "QUEUED";

/** `PING`'s own reply, the other half of the reading above. */
const PONG_REPLY = "PONG";

/**
 * Opens a session on `driver` in the connection's database, within `call`, or throws why it could not: the connect's
 * failure (`connectFailure`), the server's refusal of the database, or the call's stop.
 */
export async function openRedisSession(
  driver: RedisDriver,
  options: RedisConnectionOptions,
  agentProfile: boolean,
  call: CallTime,
): Promise<RedisSession> {
  const hold = await openRedisClient(driver, options, { db: options.database, agentProfile, oneCommand: false }, call);
  const runs = new RunConnections((runDecoder, runCall) =>
    openRedisClient(driver, options, { db: options.database, agentProfile, oneCommand: false, runDecoder }, runCall),
  );
  return { driver, options, agentProfile, runs, hold, reopening: undefined, closed: false };
}

/**
 * Closes the session's client and its runs' connections, whatever they still read. `quit()` asks the server to close
 * and waits for its OK; it fails on a connection that is already closed, and `disconnect()` then closes the client
 * without asking (ioredis 6.2.0 only sets its state and ends the stream there), so the session is closed either way.
 */
export async function closeRedisSession(session: RedisSession): Promise<void> {
  session.closed = true;
  session.runs.close();
  const { client } = session.hold;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

/**
 * The client the package's own reads run on in `call`: the session's own, or, when the package closed it, a client
 * opened again within `call`'s time. Calls that find it closed while one such open is in flight await that open, each
 * within its own time, and share its outcome, with one exception: the open runs within the call that started it, so
 * when it failed and that call has stopped (its caller went or its deadline passed, which is also when a connect
 * timeout sized to its time fails), the failure is that call's own, and a call still live opens the client again
 * within its own time. A call whose own wait stopped raises its own stop.
 */
export async function liveClient(session: RedisSession, call: CallTime): Promise<RedisClientHold> {
  if (session.closed) throw new RefusedBeforeSendError(SESSION_CLOSED);
  if (session.hold.client.status !== "end") return session.hold;
  session.reopening ??= {
    call,
    hold: reopen(session, call).finally(() => {
      session.reopening = undefined;
    }),
  };
  const reopening = session.reopening;
  try {
    return await within(call, "connect", () => reopening.hold);
  } catch (error) {
    if (reopening.call === call || !hasStopped(reopening.call) || hasStopped(call)) throw error;
    return liveClient(session, call);
  }
}

/** Whether `call` has stopped: its signal aborted, or its deadline passed on its clock. */
function hasStopped(call: CallTime): boolean {
  return call.signal.aborted || callTimeMs(call.deadline, call.now) === 0;
}

/** Opens the session's client again within `call`, and holds it unless the session was closed meanwhile. */
async function reopen(session: RedisSession, call: CallTime): Promise<RedisClientHold> {
  const hold = await openRedisClient(
    session.driver,
    session.options,
    { db: session.options.database, agentProfile: session.agentProfile, oneCommand: false },
    call,
  );
  if (session.closed) {
    hold.client.disconnect();
    throw new RefusedBeforeSendError(SESSION_CLOSED);
  }
  session.hold = hold;
  return hold;
}

/** Whether `error` is the call's own stop, which leaves as it is rather than as the editor's "Redis error: ...". */
export function isStop(error: unknown): boolean {
  return error instanceof TimeoutError || error instanceof CancelledError;
}

/**
 * Runs the ONE command an editor text holds and answers it as one result, or throws why it did not run: the text held
 * no command or a second one, the command would change its connection, the call stopped, or the driver or the server
 * failed it. A `MULTI` the command leaves open is `scope`'s, which ends it (`endRedisScope`), and its next run is in
 * it.
 *
 * The text is read by `readRedisCommandText()`, the reading the confirmation reader and
 * the redaction reader share: each non-empty line is its own command, a line continues only inside an open quoted
 * argument or an unfinished JSON command, `#` lines are dropped, the first blank line ends the read, and a second
 * command before it is refused here too, so a caller that skipped the editor (the agent, the HTTP route) cannot run
 * the text as one command.
 *
 * The form is the first character of the first command line: `{` is the JSON command, the lossless form the Redis
 * generators fall back to and what `JSON.stringify(cmd, null, 2)` emits, and anything else is a plain command.
 */
export async function executeRedis(
  session: RedisSession,
  statement: string,
  call: CallTime,
  scope?: string,
): Promise<ExecuteAnswer> {
  if (session.closed) throw new RefusedBeforeSendError(SESSION_CLOSED);
  const read = readRedisCommandText(statement);
  if (read.kind === "empty") {
    throw new RefusedBeforeSendError("No command to run (only comments or blank lines)");
  }
  if (read.kind === "refused") throw new RefusedBeforeSendError(read.refusal);

  const typed =
    read.kind === "json"
      ? readRedisJsonCommand(read.body)
      : // A plain command line always holds a word: it is not blank, and a quote opens one.
        { command: read.words[0], args: read.words.slice(1) };
  if ("refusal" in typed) throw new RefusedBeforeSendError(typed.refusal);
  const command = typed.command.toUpperCase();
  const { args } = typed;
  const refusal = sharedConnectionRefusal(command, args);
  if (refusal !== null) throw new RefusedBeforeSendError(refusal);
  return runCommand(session.runs, command, args, scope, call);
}

/**
 * Ends the `MULTI` a run of `scope` left open, and says whether there was one (D75).
 *
 * A `MULTI` is state of the connection, and the connection of a run that left one open is kept for the run's scope
 * (`RunConnections.giveBack`). So no other run meets it, and a scope that keeps none has nothing to end and sends
 * nothing. MEASURED 2026-09-15 on redis 7.4.11 through ioredis 5.11.1 what another run would meet there: after a bare
 * `MULTI`, every later command on that connection answers the string "QUEUED" and does nothing - `SET`, `GET` and even
 * `CLIENT INFO` alike - while a second connection is untouched.
 *
 * THE ASK IS THAT SUBSTITUTION, AND IT IS NOT THE ACT. `PING` answers "PONG" outside a `MULTI` and "QUEUED" inside one,
 * so one command with a known reply of its own reads the state without changing it. It is asked first, since an `EXEC`
 * the server refused may have ended the `MULTI` or not.
 *
 * An ACL that CAN open a `MULTI` but not discard it (`+@read +ping +multi +set`, measured) raises, and must: that
 * transaction is open and `DISCARD` did not end it. Its connection is closed then, which does.
 *
 * Keys a run still watches are no transaction. Their connection is closed, which ends the watch, and nothing is asked.
 *
 * `DISCARD` and not `EXEC`: a run that queued commands and never said `EXEC` did not ask for them to run.
 */
export async function endRedisScope(session: RedisSession, scope: string, call: CallTime): Promise<EndScopeAnswer> {
  if (session.closed) throw new RefusedBeforeSendError(SESSION_CLOSED);
  const connection = session.runs.takeHeld(scope);
  if (connection === undefined) return { openTransaction: "none" };
  try {
    if (connection.leftOpen === "WATCH") return { openTransaction: "none" };
    // The server drops what a connection queued when the connection is gone.
    const ended = connection.usable ? await endMulti(connection.hold, call) : "rolled-back";
    connection.leftOpen = undefined;
    return { openTransaction: ended };
  } finally {
    // One with something still open is given back by no scope, so it is closed.
    session.runs.giveBack(connection, undefined);
  }
}

/** Ends the `MULTI` open on `hold`'s client, if one is. */
async function endMulti(hold: RedisClientHold, call: CallTime): Promise<EndScopeAnswer["openTransaction"]> {
  const reading = await onSharedConnection(hold, call, () => hold.client.call("PING"));
  if (reading === PONG_REPLY) return "none";
  if (reading !== QUEUED_REPLY) {
    // A third answer is a reading this code does not have. Reporting it as a clean connection would certify an
    // absence nobody read.
    throw new QueryError(`Cannot read Redis transaction state: PING answered ${String(reading)}`);
  }

  try {
    await within(call, "command", () => hold.client.call("DISCARD"));
  } catch (error) {
    if (isStop(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    // The reading already said a `MULTI` was open, so the server's own "there was nothing queued" can only mean that it
    // ended in between. The queue is gone either way, which is what "rolled-back" reports. Anything else is a real
    // failure - an ACL that refuses the `DISCARD`, a dead socket - and is raised.
    if (!message.includes(NO_TRANSACTION_MARKER)) throw redisError(hold, error);
  }
  return "rolled-back";
}

/**
 * One command on an open client, its failure the editor's "Redis error: ..." unless the call stopped. The
 * monitoring panels read through it too.
 */
export async function onSharedConnection<T>(
  hold: RedisClientHold,
  call: CallTime,
  command: () => Promise<T>,
): Promise<T> {
  try {
    return await within(call, "command", command);
  } catch (error) {
    if (isStop(error)) throw error;
    throw redisError(hold, error);
  }
}
