/**
 * One connection to a server, and the only module of the package that imports a socket: its dial, the start of TLS, its
 * sign-in and its requests, one at a time.
 *
 * A request that is stopped, or that is over its time, ends the connection: on a connection of its own no other answer
 * is lost with it, and the server stops its work as soon as it sees the end. Whatever else goes wrong on the socket
 * ends it as well, with the one error its request is refused with, and nothing leaves a socket event.
 */
import { X509Certificate } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, createSecureContext } from "node:tls";
import { type TlsMaterial, tlsConnectOptions } from "@libredb/provider-sdk/net";
import { BOUNDS } from "./bounds";
import type { ConnectionOptions } from "./connection-options";
import type { EgressLookup } from "./egress";
import { configError, connectionError, isEgressRefusal, notLdap, stopped, timedOut } from "./errors";
import { FrameReader } from "./frames";
import { type Entry, type Message, readMessage, type Result } from "./messages";
import { disconnected, signInRefusal, startTlsRefusal } from "./refusals";
import { LDAP_REQUESTS, message, type PageOf, type Search, searchControls } from "./requests";
import { NOT_TLS, tlsFailure } from "./tls-failure";

/** How long a request may take: what stops it, when its time is over, and the sentence that says so. */
export interface Wait {
  readonly signal: AbortSignal;
  /** In milliseconds since 1970. */
  readonly until: number;
  readonly late: string;
}

/** What is told of a search as it is answered. Each may throw, which ends the connection with that error. */
export interface Taker {
  /** The size of a message, before anything is made of it. */
  bytes(count: number): void;
  entry(entry: Entry): void;
  reference(addresses: readonly string[]): void;
}

export interface Connection {
  /** Whether it can take a request. */
  readonly isOpen: boolean;
  readonly isEnded: boolean;
  /** Whether the server sent a byte since the last request left. */
  readonly wasAnswered: boolean;
  search(search: Search, page: PageOf | undefined, taker: Taker, wait: Wait): Promise<Result>;
  whoAmI(wait: Wait): Promise<Result>;
  /** Ends it at once, and with it the request that is out. */
  destroy(): void;
  /** Tells the server that nothing more comes, and ends it. */
  close(): void;
}

const DISCONNECTION = "1.3.6.1.4.1.1466.20036";
const ENDED = "The connection was closed.";
const CLOSED = "The server closed the connection.";
const CLOSED_UNANSWERED = "The server closed the connection before it answered.";
const MAY_WANT_TLS = "This port may want TLS.";
const MAY_WANT_TLS_FIRST = "This port may want TLS with the connection, not after it.";
const TLS_NOT_STARTED = "The server took StartTLS and closed the connection before TLS was up.";
const CLIENT_UNUSABLE =
  "The client certificate and its key under SSL / TLS cannot be used: give both as PEM text, and the key that belongs to the certificate.";
const CA_UNUSABLE = "The CA certificate under SSL / TLS cannot be used: give it as PEM text.";

function codeOf(error: Error | undefined): string | undefined {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

type ResultKind = Extract<Message["kind"], "bound" | "done" | "extended">;

interface Waiting {
  readonly id: number;
  readonly kind: ResultKind;
  readonly taker: Taker | undefined;
  readonly resolve: (result: Result) => void;
  readonly reject: (error: Error) => void;
}

class LdapConnection implements Connection {
  readonly #options: ConnectionOptions;
  #socket: Socket;
  readonly #frames = new FrameReader();
  #waiting: Waiting | undefined;
  #next = 1;
  #stage: "dialling" | "plain" | "starting-tls" | "up" | "ended" = "dialling";
  #isReached = false;
  /** Whether the server ever sent a byte of LDAP. */
  #hasSpoken = false;
  #wasAnswered = false;
  #error: Error | undefined;
  #onReady: { resolve: () => void; reject: (error: Error) => void } | undefined;

  constructor(options: ConnectionOptions, lookup: EgressLookup) {
    this.#options = options;
    const { host, port, tls, startsTls } = options;
    const target = { host, port, lookup };
    const isPlain = tls === null || startsTls;
    this.#socket = isPlain ? netConnect(target) : tlsConnect({ ...target, ...tlsConnectOptions(tls) });
    this.#socket.setNoDelay(true);
    this.#socket.once("connect", () => {
      this.#isReached = true;
    });
    this.#socket.once(isPlain ? "connect" : "secureConnect", () => this.#ready(startsTls ? "plain" : "up"));
    this.#listen(this.#socket);
  }

  #listen(socket: Socket): void {
    socket.on("data", (chunk: Buffer) => this.#receive(chunk));
    // Both stay for the life of the socket, so that a late error is never unhandled.
    socket.on("error", (error: Error) => this.#lost(error));
    socket.on("close", () => this.#lost());
  }

  get isOpen(): boolean {
    return this.#stage === "up" && this.#waiting === undefined;
  }

  get isEnded(): boolean {
    return this.#stage === "ended";
  }

  get wasAnswered(): boolean {
    return this.#wasAnswered;
  }

  #ready(stage: "plain" | "up"): void {
    if (this.#stage === "ended") return;
    this.#stage = stage;
    this.#onReady?.resolve();
    this.#onReady = undefined;
  }

  #untilReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#error !== undefined) reject(this.#error);
      else this.#onReady = { resolve, reject };
    });
  }

  /** The steps of an open, in their order: the password does not leave before TLS is up. */
  async start(wait: Wait): Promise<void> {
    await this.#within(wait, this.#untilReady());
    if (this.#options.startsTls) await this.#startTls(wait);
    const { signIn } = this.#options;
    if (signIn.kind === "anonymous") return;
    const request =
      signIn.kind === "simple" ? LDAP_REQUESTS.bind(signIn.user, signIn.password) : LDAP_REQUESTS.bindExternal();
    const result = await this.#request("bound", request, wait);
    if (result.code !== 0) throw signInRefusal(result, this.#options);
  }

  async #startTls(wait: Wait): Promise<void> {
    const { tls } = this.#options;
    const result = await this.#request("extended", LDAP_REQUESTS.startTls(), wait);
    if (result.code !== 0 || tls === null) throw startTlsRefusal(result, this.#options);
    // A byte behind the answer came in the clear, and would be read as if TLS had protected it.
    if (!this.#frames.isEmpty) throw notLdap();
    const plain = this.#socket;
    plain.removeAllListeners("data");
    this.#stage = "starting-tls";
    const ready = this.#untilReady();
    this.#socket = tlsConnect({ socket: plain, ...tlsConnectOptions(tls) });
    this.#socket.once("secureConnect", () => this.#ready("up"));
    this.#listen(this.#socket);
    await this.#within(wait, ready);
  }

  search(search: Search, page: PageOf | undefined, taker: Taker, wait: Wait): Promise<Result> {
    return this.#request("done", LDAP_REQUESTS.search(search), wait, searchControls(search, page), taker);
  }

  whoAmI(wait: Wait): Promise<Result> {
    return this.#request("extended", LDAP_REQUESTS.whoAmI(), wait);
  }

  async #request(
    kind: ResultKind,
    body: Buffer,
    wait: Wait,
    controls: readonly Buffer[] = [],
    taker?: Taker,
  ): Promise<Result> {
    if (this.#error !== undefined) throw this.#error;
    if (this.#waiting !== undefined) throw new Error("A connection takes one request at a time.");
    if (wait.signal.aborted) throw stopped(wait.signal);
    if (wait.until <= Date.now()) throw timedOut(wait.late);
    const id = this.#next;
    this.#next = this.#next === 0x7fff_ffff ? 1 : this.#next + 1;
    const answer = new Promise<Result>((resolve, reject) => {
      this.#waiting = { id, kind, taker, resolve, reject };
    });
    this.#wasAnswered = false;
    this.#socket.write(message(id, body, controls));
    return this.#within(wait, answer);
  }

  /** `promise`, which ends with the connection where the wait ends first. */
  async #within<T>({ signal, until, late }: Wait, promise: Promise<T>): Promise<T> {
    const onAbort = (): void => this.#end(stopped(signal));
    const timer = setTimeout(() => this.#end(timedOut(this.#lateSentence(late))), Math.max(0, until - Date.now()));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** What is said of a time that is over, with what may be the reason where the server never said anything. */
  #lateSentence(late: string): string {
    if (!this.#isReached) return `${late} Check Host, Port and the network between.`;
    return this.#hasSpoken ? late : `${late}${this.#mayWant()}`;
  }

  /** What a server that was reached and said nothing may wait for. */
  #mayWant(): string {
    const { tls, startsTls } = this.#options;
    if (tls === null) return ` ${MAY_WANT_TLS}`;
    return startsTls ? ` ${MAY_WANT_TLS_FIRST}` : "";
  }

  destroy(): void {
    this.#end(connectionError(ENDED));
  }

  close(): void {
    if (this.isOpen) {
      const socket = this.#socket;
      this.#stage = "ended";
      this.#error = connectionError(ENDED);
      socket.end(message(this.#next, LDAP_REQUESTS.unbind()), () => socket.destroy());
      // A server that reads nothing more leaves the last bytes unsent, and would hold the socket.
      setTimeout(() => socket.destroy(), 1_000).unref();
      return;
    }
    this.destroy();
  }

  /** Ends the connection; the first error is the one that stands. */
  #end(error: Error): void {
    if (this.#stage === "ended") return;
    this.#stage = "ended";
    this.#error = error;
    this.#socket.destroy();
    this.#onReady?.reject(error);
    this.#onReady = undefined;
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.reject(error);
  }

  #receive(chunk: Buffer): void {
    this.#hasSpoken = true;
    this.#wasAnswered = true;
    try {
      for (const frame of this.#frames.feed(chunk)) {
        if (this.#stage === "ended") return;
        this.#take(frame);
      }
    } catch (error) {
      this.#end(error as Error);
    }
  }

  #take(frame: Buffer): void {
    const waiting = this.#waiting;
    waiting?.taker?.bytes(frame.length);
    const received = readMessage(frame);
    if (received.id === 0 && received.kind === "extended" && received.result.name === DISCONNECTION) {
      throw disconnected(received.result, this.#options);
    }
    // An answer to no request, a second end or an entry behind the end: nothing that follows can be trusted.
    if (waiting === undefined || received.id !== waiting.id) throw notLdap();
    if (received.kind === "intermediate") return;
    if (received.kind === "entry" && waiting.taker !== undefined) waiting.taker.entry(received.entry);
    else if (received.kind === "reference" && waiting.taker !== undefined) waiting.taker.reference(received.addresses);
    else if (received.kind === waiting.kind) {
      this.#waiting = undefined;
      waiting.resolve(received.result);
    } else throw notLdap();
  }

  /** The socket failed, or the server closed it. */
  #lost(error?: Error): void {
    if (this.#stage === "ended") return;
    if (isEgressRefusal(error)) return this.#end(error);
    const code = codeOf(error);
    const { display, tls } = this.#options;
    const failure = tls === null || code === undefined ? undefined : tlsFailure(this.#options, code);
    if (failure !== undefined) return this.#end(failure);
    if (code === "ECONNREFUSED") {
      return this.#end(connectionError(`Nothing listens on ${display}: check Host and Port.`));
    }
    if (!this.#isReached) {
      return this.#end(connectionError(`${display} could not be reached: check Host, Port and the network between.`));
    }
    // Once the server is reached, only a TLS handshake stands between the dial and the first request.
    if (this.#stage === "dialling") return this.#end(connectionError(NOT_TLS));
    if (this.#stage === "starting-tls") return this.#end(connectionError(TLS_NOT_STARTED));
    if (this.#hasSpoken) return this.#end(connectionError(CLOSED));
    this.#end(connectionError(`${CLOSED_UNANSWERED}${this.#mayWant()}`));
  }
}

/** Refuses a certificate TLS cannot use, before the server is dialled and not in OpenSSL's words. */
function refuseUnusable(tls: TlsMaterial | null): void {
  const usable = (read: () => unknown, otherwise: string): void => {
    try {
      read();
    } catch {
      throw configError(otherwise);
    }
  };
  if (tls?.cert !== undefined) usable(() => createSecureContext({ cert: tls.cert, key: tls.key }), CLIENT_UNUSABLE);
  const ca = tls?.ca;
  // Node.js takes a text without a certificate as an authority, and then trusts nobody.
  if (ca !== undefined) usable(() => [new X509Certificate(ca), createSecureContext({ ca })], CA_UNUSABLE);
}

/** A connection that is signed in and takes requests. `openMs` is a parameter for the tests alone. */
export async function openConnection(
  options: ConnectionOptions,
  lookup: EgressLookup,
  wait: Wait,
  openMs: number = BOUNDS.openMs,
): Promise<Connection> {
  if (wait.signal.aborted) throw stopped(wait.signal);
  const until = Date.now() + openMs;
  if (wait.until <= Date.now()) throw timedOut(wait.late);
  refuseUnusable(options.tls);
  const connection = new LdapConnection(options, lookup);
  const seconds = Math.max(1, Math.round(openMs / 1_000));
  try {
    await connection.start(
      until < wait.until
        ? { signal: wait.signal, until, late: `The server did not answer within ${seconds} s.` }
        : wait,
    );
    return connection;
  } catch (error) {
    connection.destroy();
    throw error;
  }
}
