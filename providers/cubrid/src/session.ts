/**
 * One signed-in connection of the server: how it is opened, its requests and their answers, and its end.
 *
 * A request that is out is always waited for, also when its call was stopped, because the next one on the connection
 * would be answered with what belongs to it. `stop.ts` says how it is made to end.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { type Charset, charsetOf } from "./charset";
import {
  type Answer,
  type ByteReader,
  type CatalogResult,
  decodeCatalogResult,
  decodeExecuted,
  decodePage,
  decodePrepared,
  ended,
  type Executed,
  FUNCTION,
  i32,
  type Page,
  type Prepared,
  type ReadCell,
  type ServerError,
  u8,
} from "./codec";
import type { CubridEndpoint } from "./connection-options";
import { askToStop, dial, STEP_TIMEOUT_MS } from "./dial";
import {
  CLOSED_WHILE_OPENING,
  configError,
  connectionError,
  ConnectionLostError,
  CubridError,
  MalformedError,
  NO_ANSWER,
  OLDER_PROTOCOL,
  OTHER_SETTINGS,
  stopped,
  stoppedUnsent,
} from "./errors";
import { forAtMost } from "./pause";
import { CODE, quoted, serverFailure, signInFailure } from "./server-failure";
import { secretForms } from "./server-text";
import { type Stoppable, untilStopped } from "./stop";
import { type AnswerBound, Transport } from "./transport";
import { cellReader } from "./values";

/** The most one answer of the sign-in may be. */
export const SIGN_IN_MAX_BYTES = 64 * 1024;
const SIGN_IN_BOUND: AnswerBound = { maxBytes: SIGN_IN_MAX_BYTES, tooLarge: () => new MalformedError() };
/** The oldest version of the protocol whose answers have the form this package reads. */
const OLDEST_PROTOCOL = 7;
/** How long the server has to end something nobody waits for. */
const TIDY_TIMEOUT_MS = 2_000;
/** How long the server has to end the transaction of a query whose first rows it sent. */
export const COMMIT_TIMEOUT_MS = 10_000;
/** What a broker answers when it signalled nobody. */
const NOBODY_SIGNALLED = -1_019;

/** What PREPARE is told: whether the rows outlive a commit, or that only the plan is wanted. */
export const PREPARE = Object.freeze({ plain: 0, plan: 0x04, holdable: 0x08 });
/** What EXECUTE is told: nothing, or to make the plan and run nothing. */
export const EXECUTE = Object.freeze({ plain: 0, planOnly: 0x0c });

/** Errors behind which the server has ended the transaction by itself: a deadlock, and a database that went away. */
const ENDS_TRANSACTION: ReadonlySet<number> = new Set([CODE.deadlock, -111, -199, -224]);

/**
 * What a new connection is asked: the version, the encoding of the database, whether a backslash and a double quote
 * mean what CUBRID gives them by default, and the user.
 */
const OPENING = `SELECT VERSION(), CHARSET('x'), CHAR_LENGTH('\\\\'), CAST("v" AS VARCHAR), CURRENT_USER FROM (SELECT 1 AS [v]) t`;

/** The number a type carries for each encoding a database can have, by its name. */
const CHARSETS: Readonly<Record<string, { readonly code: number; readonly charset: Charset }>> = Object.freeze({
  iso88591: { code: 3, charset: charsetOf("iso-8859-1") },
  euckr: { code: 4, charset: charsetOf("euc-kr") },
  utf8: { code: 5, charset: charsetOf("utf-8") },
});

/** What the server says of a connection as it is made. */
export interface SessionFacts {
  readonly version: string;
  /** The encoding of the database, by the server's name. */
  readonly charset: string;
  readonly user: string;
}

/** How a request is sent. */
export interface Asking {
  readonly signal: AbortSignal;
  /**
   * Asked when the request's turn has come, before a byte of it is written: it throws where the request may not go any
   * more, because what stood before it ended the transaction or the connection it was meant for.
   */
  readonly ready?: () => void;
  /** Where in the user's text the words of an error place the fault. */
  readonly positionIn?: (words: string) => number | undefined;
}

export interface Executing extends Asking {
  /** Whether the server commits by itself after the statement. */
  readonly commits: boolean;
  /** Whether the first page is wanted, which the server gives for some kinds of statements alone. */
  readonly fetches: boolean;
  /** How long the statement may run, in milliseconds; 0 for no bound. */
  readonly timeoutMs?: number;
  readonly flag?: number;
}

export class Session implements Stoppable {
  /** The error the server ended the transaction for, since this was last cleared. */
  rolledBackBy: number | undefined;
  /** Whether a COMMIT or a ROLLBACK among the statements ended the transaction. */
  transactionEnded = false;
  /** How many statements have a result here that a rollback would end. */
  openReads = 0;
  /** Whether a statement left something here that a new connection would be without, or did not end that is known of. */
  holdsState = false;
  private readonly read: ReadCell<unknown>;

  private constructor(
    private readonly transport: Transport,
    private readonly endpoint: CubridEndpoint,
    private readonly egress: SocketEgress | undefined,
    private readonly processId: number,
    /** Every form of the password, which no text of the server may hold. */
    readonly forms: readonly string[],
    readonly facts: SessionFacts,
  ) {
    const own = CHARSETS[facts.charset]?.code;
    const byCode = new Map(Object.values(CHARSETS).map(({ code, charset }) => [code, charset]));
    // The field says how the database's own text is stored; a column with an encoding of its own says so itself.
    this.read = cellReader((code) => (code === own ? undefined : byCode.get(code)) ?? endpoint.charset);
  }

  static async open(endpoint: CubridEndpoint, egress: SocketEgress | undefined, signal: AbortSignal): Promise<Session> {
    const forms = secretForms([endpoint.password]);
    const transport = new Transport(await dial(endpoint, egress, signal));
    try {
      const processId = await signIn(transport, endpoint, signal, forms);
      const facts = await askFacts(transport, endpoint, signal, forms);
      return new Session(transport, endpoint, egress, processId, forms, facts);
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  /** Whether another request can be sent on it. */
  get usable(): boolean {
    return !this.transport.closed;
  }

  /** Whether it was closed because a statement on it was stopped and did not end. */
  get closedByStop(): boolean {
    const { endedBy } = this.transport;
    return endedBy instanceof CubridError && (endedBy.kind === "cancelled" || endedBy.kind === "timeout");
  }

  get charset(): Charset {
    return this.endpoint.charset;
  }

  /** The server's words, ready to be shown. */
  shown(words: string): string {
    return quoted(words, this.forms);
  }

  /** Has the server read `text`, which is in the encoding of the connection. */
  prepare(text: Buffer, commits: boolean, asking: Asking, flag: number = PREPARE.holdable): Promise<Prepared> {
    return this.ask(FUNCTION.prepare, [ended(text), u8(flag), u8(commits ? 1 : 0)], asking, true, decodePrepared);
  }

  /** Runs what PREPARE read. */
  execute({ handle, columns }: Prepared, executing: Executing): Promise<Executed<unknown>> {
    const { commits, fetches, timeoutMs = 0, flag = EXECUTE.plain } = executing;
    const nothing = Buffer.alloc(0);
    const args = [i32(handle), u8(flag), i32(0), i32(0), nothing, u8(fetches ? 1 : 0), u8(commits ? 1 : 0)];
    args.push(u8(1), Buffer.alloc(8), i32(timeoutMs));
    return this.ask(FUNCTION.execute, args, executing, true, (total, body) =>
      decodeExecuted(total, body, fetches ? columns : undefined, this.read),
    );
  }

  /** The rows of a result from its row `from` on, as many as the server puts into one answer. */
  fetchPage({ handle, columns }: Prepared, from: number, asking: Asking): Promise<Page<unknown>> {
    // The server keeps to no number of rows, so this one is only what it asks for.
    const args = [i32(handle), i32(from), i32(1_000), u8(0), i32(0)];
    return this.ask(FUNCTION.fetch, args, asking, false, (_, body) => decodePage(body, columns, from, this.read));
  }

  /** The plan of what was executed with `EXECUTE.planOnly`. */
  planText({ handle }: Prepared, asking: Asking): Promise<Buffer> {
    return this.ask(FUNCTION.planText, [i32(handle), u8(1)], asking, false, (_, body) => body.take(body.left));
  }

  /** The foreign keys of `table`, which is `owner.name`, as a result to fetch. */
  foreignKeys(table: Buffer, asking: Asking): Promise<CatalogResult> {
    const FOREIGN_KEYS = 17;
    const args = [i32(FOREIGN_KEYS), ended(table), Buffer.alloc(0), u8(0), i32(0)];
    return this.ask(FUNCTION.schema, args, asking, false, decodeCatalogResult);
  }

  /** A part of a large object, which is empty behind its end. */
  readLob(locator: Buffer, offset: number, length: number, asking: Asking): Promise<Buffer> {
    const place = Buffer.alloc(8);
    place.writeBigInt64BE(BigInt(offset));
    return this.ask(FUNCTION.readLob, [locator, place, i32(length)], asking, false, (size, body) => {
      if (size > length) throw new MalformedError();
      return Buffer.from(body.take(size));
    });
  }

  /** Ends the transaction. Whatever the server answers, it holds no longer. */
  async end(commits: boolean, asking: Asking): Promise<void> {
    await this.ask(FUNCTION.endTransaction, [u8(commits ? 1 : 2)], asking, false, () => {});
  }

  /**
   * Commits a query whose rows are not all read. A stop of the call does not reach it, since what ran is to be kept or
   * not, and the connection is closed where the server does not answer within `COMMIT_TIMEOUT_MS` of its turn.
   */
  async commitRead(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = (): void => {
      timer = setTimeout(() => this.close(), COMMIT_TIMEOUT_MS);
    };
    try {
      await this.end(true, { signal: new AbortController().signal, ready });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ends something on the server that the caller does not need the end of, and never fails. It is waited for no longer
   * than its time, and a connection that does not answer within that is closed.
   */
  async tidy(work: (asking: Asking) => Promise<unknown>): Promise<void> {
    if (!this.usable) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // It may stand behind a statement that runs, whose time is its own, so its time starts with its turn.
    const ready = (): void => {
      timer ??= setTimeout(() => this.close(), TIDY_TIMEOUT_MS);
    };
    const over = work({ signal: new AbortController().signal, ready })
      .catch(() => {})
      .then(() => clearTimeout(timer));
    await forAtMost(TIDY_TIMEOUT_MS, over);
  }

  closeHandle({ handle }: Prepared, commits: boolean, asking: Asking): Promise<void> {
    return this.ask(FUNCTION.closeHandle, [i32(handle), u8(commits ? 1 : 0)], asking, false, () => {});
  }

  async signal(): Promise<boolean> {
    const { processId, endpoint, egress } = this;
    const { localPort } = this.transport;
    try {
      const time = AbortSignal.timeout(STEP_TIMEOUT_MS);
      return (await askToStop(endpoint, egress, { processId, localPort }, time)) !== NOBODY_SIGNALLED;
    } catch {
      // Nobody can say whether the broker heard it. The statement is waited for either way.
      return true;
    }
  }

  async round(): Promise<void> {
    await this.transport.request(FUNCTION.version, [u8(0)], AbortSignal.timeout(TIDY_TIMEOUT_MS)).catch(() => {});
  }

  /** Says goodbye and closes the socket. It never fails. */
  leave(): Promise<void> {
    return this.transport.leave(FUNCTION.closeConnection);
  }

  close(error?: CubridError): void {
    this.transport.close(error);
  }

  /** What `read` makes of the answer to a request. `signals` says that the server may work long on it. */
  private ask<T>(
    fn: number,
    args: readonly Buffer[],
    { signal, ready, positionIn }: Asking,
    signals: boolean,
    read: (result: number, body: ByteReader) => T,
  ): Promise<T> {
    const work = async (): Promise<T> => {
      ready?.();
      if (!this.usable) throw new ConnectionLostError();
      const answer = await untilStopped(this, () => this.transport.request(fn, args), {
        stop: signal,
        signals,
        interrupted: (each: Answer) => each.failed && each.error.code === CODE.interrupted,
      });
      if (answer.failed) throw this.failure(answer.error, signal, positionIn);
      try {
        return read(answer.result, answer.body);
      } catch (error) {
        // An answer that cannot be read leaves nothing to go on from.
        if (error instanceof MalformedError) this.close();
        throw error;
      }
    };
    // A request with `ready` is the first of its statement; those behind it follow something that was sent.
    return this.transport.inTurn(signal, work, ready === undefined ? stopped : stoppedUnsent);
  }

  private failure(error: ServerError, signal: AbortSignal, positionIn: Asking["positionIn"]): CubridError {
    if (ENDS_TRANSACTION.has(error.code)) this.rolledBackBy = error.code;
    if (error.code === CODE.interrupted && signal.aborted) return stopped(signal);
    return serverFailure(error, { forms: this.forms, charset: this.endpoint.charset, positionIn });
  }
}

/** Sends one step of the opening, which has its own time and closes the socket with it. */
async function step(
  transport: Transport,
  signal: AbortSignal,
  send: (signal: AbortSignal) => Promise<Answer>,
  refusal: (error: ServerError) => CubridError,
): Promise<Extract<Answer, { failed: false }>> {
  const time = AbortSignal.timeout(STEP_TIMEOUT_MS);
  let answer: Answer;
  try {
    answer = await send(AbortSignal.any([signal, time]));
  } catch (error) {
    if (time.aborted && !signal.aborted) throw connectionError(NO_ANSWER);
    throw error instanceof ConnectionLostError ? connectionError(CLOSED_WHILE_OPENING) : error;
  }
  if (answer.failed) throw refusal(answer.error);
  return answer;
}

/** `text` in a field of `length` bytes, the rest of it NUL. */
function field(text: Buffer, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  text.copy(bytes);
  return bytes;
}

/** How the client names itself in the server's list of connections. */
const PROGRAM = Buffer.from("LibreDB Studio\0");

/** Signs in, and answers the number of the process that serves the connection. */
async function signIn(
  transport: Transport,
  { database, user, password, charset }: CubridEndpoint,
  signal: AbortSignal,
  forms: readonly string[],
): Promise<number> {
  const encoded = [database, user, password].map((each) => field(charset.encode(each) ?? Buffer.alloc(0), 32));
  const driver = Buffer.concat([Buffer.of(0, PROGRAM.length), PROGRAM]);
  const SESSION_BYTES = 20;
  const bytes = Buffer.concat([...encoded, field(driver, 512), Buffer.alloc(SESSION_BYTES)]);
  const { result, body } = await step(
    transport,
    signal,
    (each) => transport.send(bytes, each, SIGN_IN_BOUND),
    (error) => signInFailure(error, database, { forms, charset }),
  );
  const broker = body.take(8);
  if (((broker[4] as number) & 0x3f) < OLDEST_PROTOCOL) throw connectionError(OLDER_PROTOCOL);
  return result;
}

/** What the server says of itself. @throws {CubridError} Where it reads statements another way than this package. */
async function askFacts(
  transport: Transport,
  { charset }: CubridEndpoint,
  signal: AbortSignal,
  forms: readonly string[],
): Promise<SessionFacts> {
  const ask = (fn: number, args: readonly Buffer[]) =>
    step(
      transport,
      signal,
      (each) => transport.request(fn, args, each),
      (error) => serverFailure(error, { forms, charset }),
    );
  const read = await ask(FUNCTION.prepare, [ended(Buffer.from(OPENING)), u8(PREPARE.plain), u8(0)]);
  const { handle, columns } = decodePrepared(read.result, read.body);
  const args = [i32(handle), u8(EXECUTE.plain), i32(0), i32(0), Buffer.alloc(0), u8(1), u8(0), u8(1), Buffer.alloc(8)];
  const run = await ask(FUNCTION.execute, [...args, i32(0)]);
  const cells = cellReader(() => charset);
  const { page } = decodeExecuted(run.result, run.body, columns, cells);
  await ask(FUNCTION.endTransaction, [u8(2)]);
  const [version, stored, backslashes, quotes, user] = page?.rows[0] ?? [];
  if (typeof version !== "string" || typeof stored !== "string" || typeof user !== "string") throw new MalformedError();
  if (backslashes !== 2 || quotes !== "1") throw configError(OTHER_SETTINGS);
  return { version: quoted(version, forms), charset: stored, user: quoted(user, forms) };
}
