/**
 * One connection to the server and what runs on it: one flight of statements at a time, each flight sent whole, its
 * answer read by the order the protocol gives it. Bytes out of that order end the connection.
 *
 * Nothing of a flight stays open on the server behind it: there is no cursor to fetch from. So a result that Studio
 * reads slowly makes the socket wait, and the server with it.
 */
import { CONNECTION_REUSE_MAX_BYTES, type SocketEgress } from "@libredb/provider-sdk/calls";
import { type ResultColumn, readColumns, readRow } from "./columns";
import type { RedshiftEndpoint } from "./connection-options";
import { dial, FIRST_ANSWER_MS, type WireSocket } from "./dial";
import {
  CLOSED_AT_START,
  connectionError,
  ConnectionLostError,
  MalformedError,
  NO_ANSWER,
  type RedshiftError,
  rowTooLarge,
  streamsData,
} from "./errors";
import { forAtMost, unlessStopped } from "./pause";
import { readReport, type Report, serverFailure } from "./server-failure";
import { secretForms } from "./server-text";
import { type CancelKey, SignIn } from "./sign-in";
import { Turns } from "./turns";
import {
  cancelRequest,
  Content,
  LETTER,
  MessageReader,
  type MessageTaker,
  runs,
  startup,
  type Statement,
  SYNC,
  TERMINATE,
} from "./wire";

/** The most one row may be: a SUPER value can be 16 MB, and its text is longer. */
export const ROW_MAX_BYTES = 32 * 1024 * 1024;
/** How long the server has to take a request to cancel. */
const CANCEL_MS = 5_000;
/** How long the server has to close a connection that said goodbye. */
const LEAVE_MS = 2_000;

/** Whether a session is in no transaction, in one, or in one that failed. */
export type Status = "I" | "T" | "E";

/** Who reads the answer of a flight's described statement. */
export interface Reading {
  columns(columns: readonly ResultColumn[]): void;
  /** Told of a row by the size of its content. Answers whether the row is to be read. */
  begins(size: number): boolean;
  row(cells: unknown[], size: number): void;
  notice(report: Report): void;
  /** The statement ended with the server's word on it, or with none where the row limit or an empty text ended it. */
  complete(tag: string | undefined): void;
}

/** A flight nobody reads. */
const NOBODY: Reading = {
  columns: () => {},
  begins: () => false,
  row: () => {},
  notice: () => {},
  complete: () => {},
};

/** Beside every answer the server may send these. */
const ASIDE: ReadonlySet<number> = new Set([LETTER.notice, LETTER.parameter, LETTER.notification]);
const STREAMS: ReadonlySet<number> = new Set([LETTER.copyIn, LETTER.copyOut, LETTER.copyBoth]);

type Phase = "parse" | "bind" | "describe" | "execute";
const AFTER_BIND: ReadonlySet<number> = new Set([LETTER.columns, LETTER.noColumns]);
const AFTER_EXECUTE: ReadonlySet<number> = new Set([LETTER.row, LETTER.complete, LETTER.suspended, LETTER.empty]);
const EXPECTED: Readonly<Record<Phase, ReadonlySet<number>>> = {
  parse: new Set([LETTER.parsed]),
  bind: new Set([LETTER.bound]),
  describe: AFTER_BIND,
  execute: AFTER_EXECUTE,
};

/** Reads the answer of one flight. */
class Flight implements MessageTaker {
  /** Whether the server was asked to stop it. */
  asked = false;
  bytes = 0;
  failure: RedshiftError | undefined;
  private at = 0;
  private phase: Phase = "parse";
  private columns: readonly ResultColumn[] = [];
  /** Whether the statement that runs now described its columns, without which it has no rows. */
  private hasRows = false;

  constructor(
    private readonly statements: readonly Statement[],
    private readonly reading: Reading,
    private readonly forms: readonly string[],
    private readonly over: (status: Status) => void,
  ) {}

  begins(letter: number, size: number): boolean {
    this.bytes += size;
    if (letter === LETTER.notice || letter === LETTER.error) return true;
    if (ASIDE.has(letter)) return false;
    if (this.failure !== undefined || this.at === this.statements.length) {
      if (letter !== LETTER.ready) throw new MalformedError();
      return true;
    }
    if (STREAMS.has(letter)) throw streamsData();
    if (!EXPECTED[this.phase].has(letter)) throw new MalformedError();
    if (letter !== LETTER.row) return true;
    if (!this.hasRows) throw new MalformedError();
    if (!this.reading.begins(size)) return false;
    if (size > ROW_MAX_BYTES) throw rowTooLarge();
    return true;
  }

  takes(letter: number, content: Buffer): void {
    switch (letter) {
      case LETTER.notice:
        return this.reading.notice(readReport(content));
      case LETTER.error:
        return this.fail(readReport(content));
      case LETTER.ready:
        return this.end(new Content(content));
      case LETTER.row:
        return this.reading.row(readRow(content, this.columns), content.length);
      case LETTER.columns:
        this.columns = readColumns(content);
        this.hasRows = true;
        this.reading.columns(this.columns);
        this.phase = "execute";
        return;
      case LETTER.complete:
        return this.next(tagOf(content));
    }
    // The rest have no content.
    if (content.length > 0) throw new MalformedError();
    if (letter === LETTER.parsed) this.phase = "bind";
    else if (letter === LETTER.bound) this.phase = this.described ? "describe" : "execute";
    else if (letter === LETTER.noColumns) this.phase = "execute";
    else this.next(undefined);
  }

  private get described(): boolean {
    return this.statements[this.at]?.described === true;
  }

  private next(tag: string | undefined): void {
    if (this.described) this.reading.complete(tag);
    this.at += 1;
    this.phase = "parse";
    this.hasRows = false;
  }

  private fail(report: Report): void {
    const statement = this.described ? this.statements[this.at]?.text : undefined;
    // The first one is why: a server that is stopped says that too.
    this.failure ??= serverFailure(report, { forms: this.forms, statement, asked: this.asked });
  }

  private end(content: Content): void {
    const status = String.fromCharCode(content.byte());
    content.end();
    if (status !== "I" && status !== "T" && status !== "E") throw new MalformedError();
    this.over(status);
  }
}

/** The word of a completed statement, such as `INSERT 0 3`. */
function tagOf(bytes: Buffer): string {
  const content = new Content(bytes);
  const tag = content.text().toString("latin1");
  content.end();
  return tag;
}

export class Session {
  status: Status = "I";
  /** Whether one of its statements read so much that the connection is not used for another run. */
  worn = false;
  readonly turns = new Turns();
  forms: readonly string[] = [];
  /** Whether the server gives itself the version Redshift does. */
  isRedshift = false;
  private cancelKey: CancelKey | undefined;
  private readonly reader = new MessageReader({
    begins: (letter, size) => this.taker().begins(letter, size),
    takes: (letter, content) => this.taker().takes(letter, content),
  });
  private signingIn: SignIn | undefined;
  private flight: Flight | undefined;
  /** Runs while the server has not answered anything yet. */
  private firstAnswer: ReturnType<typeof setTimeout> | undefined;
  private endedBy: unknown;
  private readonly gone = Promise.withResolvers<void>();
  /** Rejects what waits for an answer now. */
  private refuse: ((error: unknown) => void) | undefined;

  private constructor(
    private readonly endpoint: RedshiftEndpoint,
    private readonly egress: SocketEgress | undefined,
    private readonly socket: WireSocket,
  ) {
    socket.on("data", (chunk) => this.take(chunk));
    socket.on("error", () => this.lose(new ConnectionLostError()));
    socket.on("close", () => {
      this.lose(new ConnectionLostError());
      this.gone.resolve();
    });
  }

  /** A session of the endpoint's user, signed in. One sign-in is made, whatever becomes of it. */
  static async open(
    endpoint: RedshiftEndpoint,
    egress: SocketEgress | undefined,
    signal: AbortSignal,
  ): Promise<Session> {
    const session = new Session(endpoint, egress, await dial(endpoint, egress, signal));
    try {
      await unlessStopped(session.signIn(), signal);
      return session;
    } catch (error) {
      session.destroy();
      throw error instanceof ConnectionLostError ? new ConnectionLostError(CLOSED_AT_START) : error;
    }
  }

  /** Whether another flight can be sent on it. */
  get usable(): boolean {
    return this.endedBy === undefined;
  }

  get busy(): boolean {
    return this.flight !== undefined;
  }

  /** What the server calls the session, where it said so. */
  get pid(): number | undefined {
    return this.cancelKey?.pid;
  }

  private async signIn(): Promise<void> {
    const { user, database } = this.endpoint;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.refuse = reject;
    const signingIn = new SignIn(this.endpoint, (bytes) => void this.socket.write(bytes), resolve);
    this.signingIn = signingIn;
    this.firstAnswer = setTimeout(() => this.lose(connectionError(NO_ANSWER)), FIRST_ANSWER_MS);
    this.socket.write(startup(user, database));
    try {
      await promise;
    } finally {
      clearTimeout(this.firstAnswer);
    }
    this.signingIn = undefined;
    this.refuse = undefined;
    this.cancelKey = signingIn.cancelKey;
    this.isRedshift = signingIn.isRedshift;
    this.forms = secretForms(signingIn.secrets);
  }

  /** Sends `statements` and a Sync, and settles once the server is ready for more. */
  async send(statements: readonly Statement[], reading: Reading = NOBODY): Promise<void> {
    if (!this.usable) throw new ConnectionLostError();
    if (this.busy) throw new Error("A session was handed a flight while another was on its way.");
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const flight = new Flight(statements, reading, this.forms, (status) => {
      // At once: what the server sends behind it is no part of the flight.
      this.flight = undefined;
      this.refuse = undefined;
      this.status = status;
      resolve();
    });
    this.flight = flight;
    this.refuse = reject;
    this.socket.write(Buffer.concat([...statements.map(runs), SYNC]));
    try {
      await promise;
    } catch (error) {
      // A server that ends a session says why before it closes the connection.
      throw flight.failure ?? error;
    } finally {
      this.worn ||= flight.bytes > CONNECTION_REUSE_MAX_BYTES;
    }
    if (flight.failure !== undefined) throw flight.failure;
  }

  /** Makes the server wait with what it still has to send. */
  pause(): void {
    this.socket.pause();
  }

  resume(): void {
    this.socket.resume();
  }

  /**
   * Asks the server, over a connection of its own, to stop what runs here. It never fails, and it is bounded. Answers
   * whether the request is over: one that was written and not taken in time could still stop what runs here next.
   */
  async requestCancel(): Promise<boolean> {
    const { flight, cancelKey } = this;
    if (flight === undefined || cancelKey === undefined) return true;
    flight.asked = true;
    const signal = AbortSignal.timeout(CANCEL_MS);
    let socket: WireSocket | undefined;
    let isOver = true;
    try {
      socket = await dial(this.endpoint, this.egress, signal);
      const closed = Promise.withResolvers<void>();
      socket.on("close", closed.resolve);
      // A socket that is not read does not see the server's end.
      socket.resume();
      isOver = false;
      socket.write(cancelRequest(cancelKey.pid, cancelKey.secret));
      await unlessStopped(closed.promise, signal);
      isOver = true;
    } catch {
      // What the statement does next shows whether the request was heard.
    } finally {
      socket?.destroy();
    }
    return isOver;
  }

  /** Ends the session. It never fails, and it is bounded. */
  async leave(): Promise<void> {
    if (this.usable && !this.busy) {
      this.endedBy = new ConnectionLostError();
      this.socket.resume();
      this.socket.write(TERMINATE);
      this.socket.end();
      await forAtMost(LEAVE_MS, this.gone.promise);
    }
    this.destroy();
  }

  /** Asks the server to stop what runs here and ends the session. It never fails, and it is bounded. */
  async abandon(): Promise<void> {
    await this.requestCancel();
    this.destroy();
  }

  destroy(): void {
    this.lose(new ConnectionLostError());
    this.socket.destroy();
  }

  private taker(): MessageTaker {
    return this.flight ?? this.signingIn ?? IDLE;
  }

  private take(chunk: Buffer): void {
    clearTimeout(this.firstAnswer);
    if (!this.usable) return;
    try {
      this.reader.push(chunk);
    } catch (error) {
      this.lose(error);
    }
  }

  /** The connection is not used again; `error` is what its flight ends with. */
  private lose(error: unknown): void {
    this.endedBy ??= error;
    this.socket.destroy();
    this.flight = undefined;
    this.refuse?.(this.endedBy);
    this.refuse = undefined;
  }
}

/** Between two flights the server may only say something aside; an error then is the end of the session. */
const IDLE: MessageTaker = {
  begins(letter) {
    if (!ASIDE.has(letter)) throw new MalformedError();
    return false;
  },
  takes() {},
};
