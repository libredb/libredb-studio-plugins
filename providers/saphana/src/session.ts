/**
 * One signed-in connection of the server: how it is opened, a request and its answer, and its end.
 *
 * A tenant's name is asked of the server on the port the user gave, and only the port of the answer is used: the socket
 * goes to the user's own Host again, since the server knows itself under an address of its own. A connection whose
 * opening is stopped closes its socket, and the server ends what stood on it.
 */
import { randomBytes } from "node:crypto";
import type { SocketEgress, Warning } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { NONCE_BYTES, offer, prove } from "./auth";
import { toCesu } from "./cesu";
import {
  type Answer,
  decodeOptions,
  MESSAGE,
  neededPart,
  type OptionValue,
  optionsPart,
  PART,
  partOf,
  type Request,
} from "./codec";
import type { HanaEndpoint } from "./connection-options";
import {
  configError,
  connectionError,
  ConnectionLostError,
  HanaError,
  MalformedError,
  stopped,
  stoppedUnsent,
} from "./errors";
import { forAtMost } from "./pause";
import {
  CODE,
  databaseMissing,
  quoted,
  readServerError,
  schemaMissing,
  type ServerError,
  serverFailure,
  signInFailure,
} from "./server-failure";
import { secretForms } from "./server-text";
import { timed, Transport } from "./transport";

/** The most one answer of the opening may be. */
export const LOGIN_MAX_BYTES = 64 * 1024;
/** How long the server has to end something nobody waits for: a cursor or a prepared statement. */
const TIDY_TIMEOUT_MS = 2_000;
const LOGIN_BOUND = { maxBytes: LOGIN_MAX_BYTES, tooLarge: () => new MalformedError() };

/** The options of a connection, by the number the protocol gives them. */
const OPTION = Object.freeze({
  connectionId: 1,
  completeArrayExecution: 2,
  locale: 3,
  dataFormat: 12,
  selectForUpdate: 14,
  distribution: 15,
  dataFormat2: 23,
  version: 44,
  database: 45,
});
/** The version of the form of the values this package reads. */
const DATA_FORMAT = 8;
const CONNECT_OPTIONS = Object.freeze({
  [OPTION.dataFormat]: DATA_FORMAT,
  [OPTION.dataFormat2]: DATA_FORMAT,
  [OPTION.distribution]: 0,
  [OPTION.completeArrayExecution]: true,
  [OPTION.selectForUpdate]: true,
  [OPTION.locale]: "en_US",
});

/** What a question for a database's port is made of, and its answer. */
const DATABASE_INFO = Object.freeze({ name: 1, port: 3, here: 4 });

const TRANSACTION = Object.freeze({ rolledBack: 0, committed: 1, readOnly: 7 });

/** How the client names itself in the server's list of connections; the machine's name is never sent. */
const CLIENT_CONTEXT = Object.freeze({ 1: manifest.contract, 2: "LibreDB Studio", 3: "LibreDB Studio" });
const CLIENT_ID = " 1@libredb-studio";

/** Sends one step of the opening. @throws {HanaError} What the server says where it refuses it, or does not answer. */
async function step(
  transport: Transport,
  request: Request,
  signal: AbortSignal,
  forms: readonly string[],
  refusal: (error: ServerError) => HanaError = (error) => signInFailure(error, forms),
): Promise<Answer> {
  const answer = await timed(signal, (each) => transport.send(request, each, LOGIN_BOUND));
  if (answer.failed) throw refusal(readServerError(neededPart(answer, PART.error)));
  return answer;
}

const textOption = (value: OptionValue | undefined): string => (typeof value === "string" ? value : "");

/** The port of the database the endpoint names, or undefined where `transport` leads to it already. */
async function portOfDatabase(
  transport: Transport,
  { database, tunnelled }: HanaEndpoint,
  signal: AbortSignal,
  forms: readonly string[],
): Promise<number | undefined> {
  if (database === undefined) return undefined;
  const question = optionsPart(PART.databaseInfo, { [DATABASE_INFO.name]: database });
  const answer = await step(transport, { type: MESSAGE.databaseInfo, parts: [question] }, signal, forms, (error) =>
    error.code === CODE.noDatabase ? databaseMissing(database) : signInFailure(error, forms),
  );
  const info = decodeOptions(neededPart(answer, PART.databaseInfo));
  if (info.get(DATABASE_INFO.here) === true) return undefined;
  const port = info.get(DATABASE_INFO.port);
  if (typeof port !== "number" || port < 1 || port > 65_535) throw new MalformedError();
  if (tunnelled) {
    throw configError(
      `Database ${database} is on port ${port} of this server, which the SSH tunnel does not reach. Set Port to ${port} and leave Database empty.`,
    );
  }
  return port;
}

/** A connection to the endpoint's database that is not signed in yet. */
async function reach(
  endpoint: HanaEndpoint,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
  forms: readonly string[],
): Promise<Transport> {
  const first = await Transport.open(endpoint, endpoint.port, egress, signal);
  let port: number | undefined;
  try {
    port = await portOfDatabase(first, endpoint, signal, forms);
  } catch (error) {
    first.close();
    throw error;
  }
  if (port === undefined) return first;
  first.close();
  return Transport.open(endpoint, port, egress, signal);
}

/** Signs in, and answers what the server says of the connection. */
async function signIn(
  transport: Transport,
  { user, password }: HanaEndpoint,
  signal: AbortSignal,
  forms: readonly string[],
): Promise<ReadonlyMap<number, OptionValue>> {
  const nonce = randomBytes(NONCE_BYTES);
  const asked = await step(
    transport,
    { type: MESSAGE.authenticate, parts: [optionsPart(PART.clientContext, CLIENT_CONTEXT), offer(user, nonce)] },
    signal,
    forms,
  );
  const proof = await prove(user, password, nonce, neededPart(asked, PART.authentication));
  const connected = await step(
    transport,
    {
      type: MESSAGE.connect,
      parts: [
        proof.part,
        { kind: PART.clientId, count: 1, body: Buffer.from(CLIENT_ID) },
        optionsPart(PART.connectOptions, CONNECT_OPTIONS),
      ],
    },
    signal,
    forms,
  );
  proof.check(partOf(connected, PART.authentication));
  const options = decodeOptions(neededPart(connected, PART.connectOptions));
  if (options.get(OPTION.dataFormat2) !== DATA_FORMAT) throw new MalformedError();
  return options;
}

/** What the server says of a connection as it is made. */
export interface SessionFacts {
  readonly version: string;
  readonly database: string;
}

/** What an answer says beside its results. */
export interface Reply {
  readonly answer: Answer;
  readonly warnings: readonly Warning[];
  /** Whether the server rolled the transaction back with it. */
  readonly rolledBack: boolean;
}

/** How a statement is sent. */
export interface Sending {
  /** Whether the server commits by itself after it. */
  readonly commits: boolean;
  /** The text of the user it came from, for the position of a fault. */
  readonly statement?: string;
  readonly options?: number;
  /**
   * Asked when the request's turn has come, before a byte of it is written: it throws where the request may not go any
   * more, because what stood before it ended the transaction or the connection it was meant for.
   */
  readonly ready?: () => void;
}

const COMMITTING: Sending = { commits: true };

export class Session {
  /** Whether a transaction on it ended since this was last cleared. */
  transactionEnded = false;
  /** The error the server ended the transaction for. */
  rolledBackBy: number | undefined;

  private constructor(
    private readonly transport: Transport,
    /** Every form of the password, which no text of the server may hold. */
    readonly forms: readonly string[],
    readonly readOnly: boolean,
    readonly facts: SessionFacts,
  ) {}

  /** Opens a connection. With `readOnly` the server refuses writes on it, but for what its setting does not cover. */
  static async open(
    endpoint: HanaEndpoint,
    egress: SocketEgress | undefined,
    signal: AbortSignal,
    readOnly: boolean,
  ): Promise<Session> {
    const forms = secretForms([endpoint.password]);
    const transport = await reach(endpoint, egress, signal, forms);
    try {
      const options = await signIn(transport, endpoint, signal, forms);
      const database = textOption(options.get(OPTION.database));
      const session = new Session(transport, forms, readOnly, {
        version: quoted(textOption(options.get(OPTION.version)), forms),
        database: quoted(database, forms),
      });
      if (endpoint.database !== undefined && endpoint.database.toUpperCase() !== database.toUpperCase()) {
        throw configError(`The server connected to database ${session.facts.database}, not to ${endpoint.database}.`);
      }
      if (endpoint.schema !== undefined) await session.enter(endpoint.schema, signal);
      if (readOnly) await session.refuseWrites(signal);
      return session;
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  private async enter(schema: string, signal: AbortSignal): Promise<void> {
    await step(this.transport, statementRequest(`SET SCHEMA ${identifier(schema)}`), signal, this.forms, (error) =>
      error.code === CODE.noSchema ? schemaMissing(schema) : this.failure(error),
    );
  }

  private async refuseWrites(signal: AbortSignal): Promise<void> {
    const request = statementRequest("SET TRANSACTION READ ONLY");
    const answer = await step(this.transport, request, signal, this.forms, (error) => this.failure(error));
    if (flagsOf(answer)?.get(TRANSACTION.readOnly) !== true) {
      throw connectionError("The server did not make this connection read-only, so it was closed.");
    }
  }

  private failure(error: ServerError, statement?: string): HanaError {
    return serverFailure(error, { forms: this.forms, statement, readOnly: this.readOnly });
  }

  /** Whether another request can be sent on it. */
  get usable(): boolean {
    return !this.transport.closed;
  }

  /** Whether it was closed under a request that was stopped, by a cancel or by the end of the call's time. */
  get closedByStop(): boolean {
    const { endedBy } = this.transport;
    return endedBy instanceof HanaError && (endedBy.kind === "cancelled" || endedBy.kind === "timeout");
  }

  /** The server's words, ready to be shown. */
  shown(words: string): string {
    return quoted(words, this.forms);
  }

  /**
   * The answer to `request`.
   *
   * @throws {HanaError} What the server says where it refuses it, its position in `sending.statement`.
   */
  async ask(request: Omit<Request, "commits" | "options">, signal: AbortSignal, sending = COMMITTING): Promise<Reply> {
    const { commits, options, statement, ready } = sending;
    const sent = { ...request, commits, ...(options === undefined ? {} : { options }) };
    // The answer is read in the same turn, so the next request asks after what this one changed.
    const work = async (): Promise<Reply> => {
      ready?.();
      const answer = await this.transport.send(sent, signal);
      // Asked for, the end holds whether the answer names it, leaves it out or refuses it: the connection ends with it.
      if (request.type === MESSAGE.commit || request.type === MESSAGE.rollback) this.transactionEnded = true;
      try {
        return this.read(answer, statement);
      } catch (error) {
        // An answer that cannot be read leaves nothing to go on from.
        if (error instanceof MalformedError) this.close();
        throw error;
      }
    };
    // A request with `ready` is the first of its statement; the fetches behind it follow something that was sent.
    return this.transport.inTurn(signal, work, ready === undefined ? stopped : stoppedUnsent);
  }

  /**
   * Ends something on the server that the caller does not need the end of, and never fails. Behind a statement that
   * runs, it goes out once that is through, and the caller waits no longer than its own time. A connection that does not
   * answer it is closed by its time, and one that refuses it goes on.
   */
  async tidy(request: Omit<Request, "commits" | "options">, commits: boolean): Promise<void> {
    if (!this.usable) return;
    const time = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = (): void => {
      timer = setTimeout(() => time.abort(new ConnectionLostError()), TIDY_TIMEOUT_MS);
    };
    const done = this.ask(request, time.signal, { commits, ready })
      .then(
        () => {},
        () => {},
      )
      .finally(() => clearTimeout(timer));
    await forAtMost(TIDY_TIMEOUT_MS, done);
  }

  private read(answer: Answer, statement: string | undefined): Reply {
    const flags = flagsOf(answer);
    const rolledBack = flags?.get(TRANSACTION.rolledBack) === true;
    if (rolledBack || flags?.get(TRANSACTION.committed) === true) this.transactionEnded = true;
    const part = partOf(answer, PART.error);
    const error = part === undefined ? undefined : readServerError(part);
    if (answer.failed) {
      if (error === undefined) throw new MalformedError();
      if (rolledBack) this.rolledBackBy = error.code;
      throw this.failure(error, statement);
    }
    if (this.readOnly && flags?.get(TRANSACTION.readOnly) === false) {
      this.close();
      throw connectionError("The server ended this connection's read-only mode, so it was closed.");
    }
    return { answer, warnings: error === undefined ? [] : [this.warning(error)], rolledBack };
  }

  private warning(error: ServerError): Warning {
    const message = error.message === undefined ? "" : this.shown(error.message);
    return { message: message || `The server sent warning ${error.code} without a text.`, code: error.code };
  }

  /** Says goodbye and closes the socket. It never fails, and it ends a request that is out at once. */
  leave(): Promise<void> {
    return this.transport.leave();
  }

  /** Closes the socket, which ends the statement on the server and rolls it back. */
  close(): void {
    this.transport.close();
  }
}

/** The state of the transaction the answer tells, where it tells one. */
function flagsOf(answer: Answer): ReadonlyMap<number, OptionValue> | undefined {
  const part = partOf(answer, PART.transactionFlags);
  return part === undefined ? undefined : decodeOptions(part);
}

/** The request that runs `text`. */
export function statementRequest(text: string): Request {
  return { type: MESSAGE.execute, parts: [{ kind: PART.command, count: 1, body: toCesu(text) }] };
}

/** `name` as a name in a statement. */
function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
