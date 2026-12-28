/**
 * One session of a server: its transport, its handle and the calls sent on it.
 *
 * A session is ended by name, with CloseSession, before its socket closes: Hive and Kyuubi end a session with its
 * socket, but Impala keeps it and lets its statement run on. Where a stopped call still holds the socket, the end goes
 * out on a second one, which the servers take for any session.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { HiveEndpoint } from "./connection-options";
import {
  configError,
  connectionError,
  ConnectionLostError,
  HiveError,
  isEgressRefusal,
  LOGIN_EXPECTED,
  MalformedError,
  SessionGoneError,
  stopped,
} from "./errors";
import { unlessStopped } from "./pause";
import { quoted, serverFailure, sessionRefused } from "./server-failure";
import { secretForms } from "./server-text";
import { decodeReply, encodeCall, ThriftException, TYPE } from "./thrift/codec";
import {
  type Call,
  cancelOperation,
  closeOperation,
  closeSession,
  COLUMNAR_PROTOCOL,
  type OperationHandle,
  openSession,
  type OpenSessionAnswer,
  type SessionHandle,
  type StatusAnswer,
  succeeded,
} from "./thrift/messages";
import { connect, LOGIN_TIMEOUT_MS, type ThriftTransport } from "./transport";

/** The most the end of a session takes, its second socket included. */
export const CLOSE_TIMEOUT_MS = 5_000;

/** How long a session that is still opening when its caller is stopped may take, so that it can be ended by name. */
export const LATE_SESSION_MS = 30_000;

const NO_SESSION: SessionHandle = { guid: Buffer.alloc(16), secret: Buffer.alloc(16) };

/** What a session of `endpoint` is opened with. */
function configurationOf({ engine, database }: HiveEndpoint): Record<string, string> {
  if (engine === "impala") return { "use:database": database };
  return {
    // Hive then answers a statement before it compiled it, so a long compile can be cancelled.
    "set:hiveconf:hive.server2.async.exec.async.compile": "true",
    // Hive then names a column `id` and not `orders.id`.
    "set:hiveconf:hive.resultset.use.unique.column.names": "false",
    "use:database": database,
  };
}

/** The setting a server that guards its settings refuses to change, as Hive with SQL standard authorization does. */
const FIXED_SETTING = /\bCannot modify (\S+) at runtime\b/;

/**
 * Opens a session on the server. What is asked of a session is a convenience, so one a server lets no user change is
 * left out and the session asked for again: a long compile then cannot be cancelled, or a column is named with its
 * table.
 */
async function requestSession(
  transport: ThriftTransport,
  endpoint: HiveEndpoint,
  forms: readonly string[],
  caller: AbortSignal,
): Promise<OpenSessionAnswer> {
  const signal = later(caller, LATE_SESSION_MS);
  const configuration = configurationOf(endpoint);
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each turn asks for one setting less than the last.
    const { answer } = await send(transport, openSession(endpoint.user, configuration), forms, signal);
    const fixed = `set:hiveconf:${FIXED_SETTING.exec(answer.status.message ?? "")?.[1]}`;
    if (answer.session !== undefined || !Object.hasOwn(configuration, fixed)) return answer;
    if (caller.aborted) throw stopped(caller);
    delete configuration[fixed];
  }
}

/** A signal that stops `ms` after `signal` did. */
function later(signal: AbortSignal, ms: number): AbortSignal {
  const controller = new AbortController();
  const stop = (): void => void setTimeout(() => controller.abort(signal.reason), ms).unref();
  signal.addEventListener("abort", stop, { once: true });
  return controller.signal;
}

/** Sends `call` and reads its answer. A transport whose answer cannot be read is not used again. */
async function send<Answer>(
  transport: ThriftTransport,
  call: Call<Answer>,
  forms: readonly string[],
  signal: AbortSignal,
): Promise<{ readonly answer: Answer; readonly bytes: number }> {
  const reply = await transport.call(encodeCall(call.name, 1, [[1, TYPE.struct, call.request]]), signal);
  try {
    const answer = decodeReply(reply, call.name, 1).struct(0);
    if (answer === undefined) throw new MalformedError();
    return { answer: call.read(answer), bytes: reply.length };
  } catch (error) {
    transport.close();
    if (!(error instanceof ThriftException)) throw error;
    throw connectionError(`The server did not carry out ${call.name}: ${quoted(error.text, forms)}`);
  }
}

/**
 * Asks a server without a login something it answers at once, whatever it is, so that a server that waits for a login
 * is known after seconds, and a session that takes long to open is not taken for one.
 */
async function expectNoLogin(transport: ThriftTransport, signal: AbortSignal): Promise<void> {
  const time = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
  try {
    await send(transport, closeSession(NO_SESSION), [], AbortSignal.any([signal, time]));
  } catch (error) {
    if (signal.aborted) throw error;
    if (time.aborted || error instanceof ConnectionLostError) throw configError(LOGIN_EXPECTED);
    throw error;
  }
}

export class Session {
  /** When its last call was answered, on the clock of `performance.now`. */
  lastAnswer = performance.now();
  private ending: Promise<void> | undefined;
  /** Whether the server said that it no longer knows the session. */
  private gone = false;

  private constructor(
    private readonly endpoint: HiveEndpoint,
    private readonly egress: SocketEgress | undefined,
    private readonly transport: ThriftTransport,
    readonly handle: SessionHandle,
    /** Every form of the connection's secret, which no text of the server may hold. */
    readonly forms: readonly string[],
  ) {}

  /**
   * Opens a session. A caller that is stopped is answered at once, and the server's answer is still waited for behind
   * it: only that answer names the session, which Impala, and every server over HTTP, would keep. `late` is given the
   * end of such a session.
   */
  static async open(
    endpoint: HiveEndpoint,
    egress: SocketEgress | undefined,
    signal: AbortSignal,
    late: (ending: Promise<void>) => void = () => {},
  ): Promise<Session> {
    const forms = secretForms(endpoint.secrets);
    const transport = await connect(endpoint, egress, signal);
    try {
      if (endpoint.auth === "none" && endpoint.transport === "binary") await expectNoLogin(transport, signal);
      if (signal.aborted) throw stopped(signal);
    } catch (error) {
      transport.close();
      throw error;
    }
    const opening = Session.request(endpoint, egress, transport, forms, signal);
    try {
      return await unlessStopped(opening, signal);
    } catch (error) {
      if (signal.aborted) {
        late(
          opening.then(
            (session) => session.end(),
            // No session was opened, and the caller has its answer.
            () => {},
          ),
        );
      }
      throw error;
    }
  }

  private static async request(
    endpoint: HiveEndpoint,
    egress: SocketEgress | undefined,
    transport: ThriftTransport,
    forms: readonly string[],
    signal: AbortSignal,
  ): Promise<Session> {
    try {
      const answer = await requestSession(transport, endpoint, forms, signal);
      if (answer.session === undefined) throw sessionRefused(answer.status, forms, endpoint.database);
      if (answer.protocol < COLUMNAR_PROTOCOL) {
        throw connectionError(
          `This server speaks version ${answer.protocol + 1} of HiveServer2's protocol, and this provider needs version ${COLUMNAR_PROTOCOL + 1} or later.`,
        );
      }
      return new Session(endpoint, egress, transport, answer.session, forms);
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  /** Whether another call can be sent on it. */
  get usable(): boolean {
    return this.ending === undefined && !this.gone && !this.transport.held && !this.transport.closed;
  }

  /** The answer to `call`, whatever its status, and how many bytes it came as. */
  async exchange<Answer>(
    call: Call<Answer>,
    signal: AbortSignal,
  ): Promise<{ readonly answer: Answer; readonly bytes: number }> {
    if (this.ending !== undefined) throw new ConnectionLostError();
    const exchanged = await send(this.transport, call, this.forms, signal);
    this.lastAnswer = performance.now();
    return exchanged;
  }

  /**
   * The answer to `call`.
   *
   * @throws {HiveError} What the server says where it did not carry the call out, its position in `statement`.
   */
  async ask<Answer extends StatusAnswer>(call: Call<Answer>, signal: AbortSignal, statement?: string): Promise<Answer> {
    const { answer } = await this.exchange(call, signal);
    if (succeeded(answer.status)) return answer;
    const failure = serverFailure(answer.status, this.forms, statement);
    if (failure instanceof SessionGoneError) this.gone = true;
    throw failure;
  }

  /** Ends the session on the server, `running` cancelled first, and closes its sockets. It never fails. */
  end(running?: OperationHandle): Promise<void> {
    this.ending ??= this.leave(running);
    return this.ending;
  }

  private async leave(running: OperationHandle | undefined): Promise<void> {
    const signal = AbortSignal.timeout(CLOSE_TIMEOUT_MS);
    const calls: Call<StatusAnswer>[] =
      running === undefined ? [] : [cancelOperation(running), closeOperation(running)];
    let transport = this.transport;
    try {
      if (transport.held || transport.closed) transport = await connect(this.endpoint, this.egress, signal);
      for (const call of [...calls, closeSession(this.handle)]) {
        // A status that is no success is no failure here: a cancelled statement of Impala is gone before it is closed.
        // oxlint-disable-next-line no-await-in-loop -- the session is closed after the statement was cancelled.
        await send(transport, call, this.forms, signal);
      }
    } catch (error) {
      // The server cannot be reached, so there is nobody to tell, and the caller was answered already.
      if (!(error instanceof HiveError) && !isEgressRefusal(error)) throw error;
    } finally {
      transport.close();
      this.transport.close();
    }
  }
}
