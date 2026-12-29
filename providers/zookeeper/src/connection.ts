/**
 * One connection to the server, and the only module of the package that imports a socket: its dial, its greeting, its
 * sign-in, the requests that wait on it and the word that asks a server for its state.
 *
 * A session of ZooKeeper is this one connection. The package keeps nothing in it, so one that ended is not taken up
 * again: the next call opens a new one (client.ts). Every answer comes in the order of the requests, so a request that
 * nobody waits for any more keeps its place in the row until its answer came.
 *
 * Whatever goes wrong on the socket ends the connection with one error, which every request that waits is refused
 * with, and nothing leaves a socket event. The other members of an ensemble are not read: Studio checked one address.
 */
import { X509Certificate } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, createSecureContext } from "node:tls";
import { type TlsMaterial, tlsConnectOptions } from "@libredb/provider-sdk/net";
import type { ConnectionOptions, SignIn } from "./connection-options";
import { respond } from "./digest-md5";
import type { EgressLookup } from "./egress";
import {
  configError,
  connectionError,
  isEgressRefusal,
  noAnswerIn,
  notZookeeper,
  ReplyCode,
  stopped,
  ZookeeperError,
} from "./errors";
import { FrameReader, REPLY_HEADER } from "./frames";
import { CODES, NO_SASL, NOT_PROVEN, openRefusal, SASL_REFUSED } from "./refusals";
import {
  type Answers,
  readAnswer,
  readGreeting,
  readReply,
  type SessionRequest,
  writeConnect,
  writeRequest,
  xidOf,
  type ZookeeperRequest,
} from "./requests";
import { NOT_TLS, tlsFailure } from "./tls-failure";
import { READS_ONLY, UNANSWERED } from "./word";

/** What is told of an answer before anything is made of it, and may refuse it. */
export interface Budget {
  bytes(count: number): void;
  values(count: number): void;
}

/** A request on its way. */
export interface Exchange<T> {
  /** The answer, or why there is none. A caller that waits for it no longer may leave it. */
  readonly answer: Promise<T>;
  /** Whether the request was handed to the socket, behind which the server may have carried it out. */
  readonly left: boolean;
  /** Nobody waits for the answer any more: a request that has not left is not sent, and one that has is not read. */
  forget(): void;
}

export interface Connection {
  /** How long the server keeps the session without a word. */
  readonly timeoutMs: number;
  /** Whether it can take another request. */
  readonly open: boolean;
  send<R extends ZookeeperRequest>(request: R, budget?: Budget): Exchange<Answers[R["name"]]>;
  /** Ends the session on the server, and the connection with it. */
  close(): Promise<void>;
}

/** The end of a connection whose server never answered, for which its state may give the reason. */
export class Unanswered extends ZookeeperError {
  constructor() {
    super("connection", UNANSWERED);
  }
}

export interface OpenTimes {
  readonly openMs?: number;
  /** The timeout that is asked for the session. */
  readonly sessionMs?: number;
}

const OPEN_MS = 10_000;
const SESSION_MS = 15_000;
const CLOSE_MS = 1_000;
const MAX_WAITING = 1_000;
const MAX_UNSENT = 16 * 1_048_576;
/** How often the connection is looked at within its session's timeout, with a ping each time. */
const LOOKS = 3;
/** After how many looks without a byte in between it is given up. */
const SILENT_LOOKS = 2;

const EVENT = -1;
const PING = -2;

export const CLOSED = "The server closed the connection.";
const ENDED = "The connection was closed.";
const SILENT = "The server stopped answering.";
const NO_TIMEOUT = "The server granted no session.";
const CLIENT_UNUSABLE =
  "The client certificate and its key under SSL / TLS cannot be used: give both as PEM text, and the key that belongs to the certificate.";

const CA_UNUSABLE = "The CA certificate under SSL / TLS cannot be used: give it as PEM text.";

interface Waiting {
  readonly xid: number;
  left: boolean;
  /** Reads the record of the reply, or settles without it where nobody waits. */
  readonly take: (code: number, record: Buffer) => void;
  readonly fail: (error: Error) => void;
}

function codeOf(error: Error | undefined): string | undefined {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

function dial({ host, port, tls }: ConnectionOptions, lookup: EgressLookup): Socket {
  const target = { host, port, lookup };
  const socket = tls === null ? netConnect(target) : tlsConnect({ ...target, ...tlsConnectOptions(tls) });
  return socket.setNoDelay(true);
}

const readyEvent = ({ tls }: ConnectionOptions): string => (tls === null ? "connect" : "secureConnect");

class ZookeeperConnection implements Connection {
  readonly #options: ConnectionOptions;
  readonly #socket: Socket;
  readonly #frames = new FrameReader();
  /** Requests that wait for room with their bytes, in their order. */
  readonly #queue = new Map<Waiting, Buffer>();
  /** Requests that left, in their order, those nobody waits for among them. */
  readonly #row: Waiting[] = [];
  readonly #greeted: Promise<Buffer>;
  #greet: ((frame: Buffer) => void) | undefined;
  #failOpen: (error: Error) => void = () => undefined;
  #stage: "dialling" | "greeting" | "signing-in" | "open" | "closing" | "ended" = "dialling";
  #reached = false;
  #error: Error | undefined;
  #next = 1;
  #timeoutMs = 0;
  #pings = 0;
  /** The looks since the last byte of the server. */
  #quiet = 0;
  #looks: ReturnType<typeof setInterval> | undefined;

  constructor(options: ConnectionOptions, lookup: EgressLookup, sessionMs: number) {
    this.#options = options;
    this.#greeted = new Promise((resolve, reject) => {
      this.#greet = resolve;
      this.#failOpen = reject;
    });
    this.#greeted.catch(() => undefined);
    this.#socket = dial(options, lookup);
    this.#socket.once("connect", () => {
      this.#reached = true;
    });
    this.#socket.once(readyEvent(options), () => {
      if (this.#stage !== "dialling") return;
      this.#stage = "greeting";
      this.#socket.write(writeConnect(sessionMs));
    });
    this.#socket.on("data", (chunk: Buffer) => this.#receive(chunk));
    this.#socket.on("drain", () => this.#pump());
    // Both stay for the life of the socket, so that a late error is never unhandled.
    this.#socket.on("error", (error: Error) => this.#lost(error));
    this.#socket.on("close", () => this.#lost());
  }

  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  get open(): boolean {
    return this.#stage === "open";
  }

  /** The steps of an open, one after the other: a later request must not go out under fewer rights. */
  async start(): Promise<void> {
    const frame = await this.#greeted;
    const { signIn } = this.#options;
    // A server that does not take the session answers with the header of a reply, and its code says why.
    if (frame.length === REPLY_HEADER) throw openRefusal(readReply(frame).code, signIn);
    const { timeoutMs, readOnly } = readGreeting(frame);
    if (timeoutMs <= 0) throw connectionError(NO_TIMEOUT);
    if (readOnly) throw connectionError(READS_ONLY);
    this.#timeoutMs = timeoutMs;
    if (signIn !== undefined) await this.#signIn(signIn);
    // A refusal to read the root proves the session as well as its figures do.
    await this.#step({ name: "exists", path: "/" }).catch((error: unknown) => {
      if (!(error instanceof ZookeeperError) || error.code !== CODES.noAuth) throw error;
    });
    if (this.#error !== undefined) throw this.#error;
    this.#stage = "open";
    this.#looks = setInterval(() => this.#look(), timeoutMs / LOOKS);
    // The session alone does not keep a process alive.
    this.#looks.unref();
  }

  async #signIn(signIn: SignIn): Promise<void> {
    const { mechanism, user, password } = signIn;
    if (mechanism === "digest") {
      await this.#step({ name: "auth", user, password });
      return;
    }
    const challenge = await this.#saslStep(Buffer.alloc(0));
    if (challenge === null) throw new ZookeeperError("authentication", NO_SASL);
    const { token, proves } = respond(challenge, signIn);
    const last = await this.#saslStep(token);
    if (last === null) throw new ZookeeperError("authentication", SASL_REFUSED);
    if (!proves(last)) throw new ZookeeperError("authentication", NOT_PROVEN);
  }

  /** A server that asks for SASL answers a wrong password as it answers a session without a sign-in. */
  #saslStep(token: Buffer): Promise<Buffer | null> {
    return this.#step({ name: "sasl", token }).catch((error: unknown) => {
      const refused = error instanceof ZookeeperError && error.code === CODES.sessionClosedNeedsSignIn;
      throw refused ? openRefusal(CODES.authFailed, this.#options.signIn) : error;
    });
  }

  #step<R extends SessionRequest | { readonly name: "exists"; readonly path: string }>(
    request: R,
  ): Promise<Answers[R["name"]]> {
    return this.send(request).answer.catch((error: unknown) => {
      throw error instanceof ReplyCode ? openRefusal(error.code, this.#options.signIn) : error;
    });
  }

  send<R extends ZookeeperRequest>(request: R, budget?: Budget): Exchange<Answers[R["name"]]> {
    const xid = xidOf(request, this.#next);
    this.#next = this.#next === 0x7fff_ffff ? 1 : this.#next + 1;
    let settle: { resolve: (answer: Answers[R["name"]]) => void; reject: (error: Error) => void } | undefined;
    const answer = new Promise<Answers[R["name"]]>((resolve, reject) => {
      settle = { resolve, reject };
    });
    // A caller that stopped waiting is told by its own signal, and nobody else hears how this ends.
    answer.catch(() => undefined);
    const waiting: Waiting = {
      xid,
      left: false,
      take: (code, record) => {
        if (settle === undefined) return;
        const { resolve, reject } = settle;
        settle = undefined;
        if (code !== 0) {
          reject(new ReplyCode(code));
          return;
        }
        try {
          budget?.bytes(record.length);
          resolve(readAnswer(request.name as R["name"], record, (values) => budget?.values(values)));
        } catch (error) {
          reject(error as Error);
          // An answer that is too much for its call is whole, and the next one begins behind it.
          if (!(error instanceof ZookeeperError) || error.kind !== "byte-budget-refusal") throw error;
        }
      },
      fail: (error) => {
        settle?.reject(error);
        settle = undefined;
      },
    };
    if (this.#error !== undefined || this.#stage === "closing") waiting.fail(this.#error ?? connectionError(ENDED));
    else {
      this.#queue.set(waiting, writeRequest(request, xid));
      this.#pump();
    }
    return {
      answer,
      get left() {
        return waiting.left;
      },
      forget: () => {
        this.#queue.delete(waiting);
        settle = undefined;
      },
    };
  }

  async close(): Promise<void> {
    if (this.#stage !== "open") {
      this.end(connectionError(ENDED));
      return;
    }
    // Behind 1,000 requests that are out it cannot leave, and the server keeps the session until its timeout.
    const { answer } = this.send({ name: "close" });
    this.#stage = "closing";
    // Those that wait are told now; their answers still come before the one to the close.
    const ended = connectionError(ENDED);
    for (const waiting of this.#queue.keys()) waiting.fail(ended);
    for (const waiting of this.#row.slice(0, -1)) waiting.fail(ended);
    this.#queue.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_MS);
    });
    await Promise.race([answer.catch(() => undefined), late]);
    clearTimeout(timer);
    this.end(ended);
  }

  /** Ends the connection; the first error is the one that stands. */
  end(error: Error): void {
    if (this.#stage === "ended") return;
    this.#stage = "ended";
    this.#error = error;
    clearInterval(this.#looks);
    this.#socket.destroy();
    this.#failOpen(error);
    for (const waiting of this.#row.splice(0)) waiting.fail(error);
    for (const waiting of this.#queue.keys()) waiting.fail(error);
    this.#queue.clear();
  }

  /** Hands requests to the socket while there is room for them. */
  #pump(): void {
    for (const [waiting, frame] of this.#queue) {
      const unsent = this.#socket.writableLength;
      if (this.#row.length >= MAX_WAITING || (unsent > 0 && unsent + frame.length > MAX_UNSENT)) return;
      this.#queue.delete(waiting);
      this.#row.push(waiting);
      waiting.left = true;
      this.#socket.write(frame);
    }
  }

  /**
   * Keeps the session, and ends it where nothing came for a while although a ping was out: a path that went silent is
   * not told by the socket for many minutes. Looks are counted and not the time between them, so that a process that
   * was held up reads what came meanwhile before it judges.
   */
  #look(): void {
    if (this.#quiet >= SILENT_LOOKS) {
      this.end(connectionError(SILENT));
      return;
    }
    this.#quiet += 1;
    this.#pings += 1;
    this.#socket.write(writeRequest({ name: "ping" }, PING));
  }

  #receive(chunk: Buffer): void {
    this.#quiet = 0;
    try {
      for (const frame of this.#frames.feed(chunk)) {
        if (this.#stage === "ended") return;
        this.#take(frame);
      }
    } catch (error) {
      this.#broken(error as Error);
    }
    this.#pump();
  }

  /** The bytes that come cannot be read on. An answer above its bound is told to the request it belongs to. */
  #broken(error: Error): void {
    if (error instanceof ZookeeperError && error.kind === "byte-budget-refusal") {
      this.#row[0]?.fail(error);
      this.end(connectionError(`${ENDED} An answer to another request was too large.`));
    } else this.end(error);
  }

  #take(frame: Buffer): void {
    if (this.#stage === "greeting") {
      this.#stage = "signing-in";
      this.#greet?.(frame);
      return;
    }
    const { xid, code, record } = readReply(frame);
    // The package sets no watch, so an event tells nobody anything.
    if (xid === EVENT) return;
    if (xid === PING && this.#pings > 0) {
      this.#pings -= 1;
      return;
    }
    const waiting = this.#row.shift();
    if (waiting === undefined || waiting.xid !== xid) {
      waiting?.fail(notZookeeper());
      throw notZookeeper();
    }
    waiting.take(code, record);
  }

  /** The socket failed, or the server closed it. */
  #lost(error?: Error): void {
    if (this.#stage === "ended") return;
    if (isEgressRefusal(error)) return this.end(error);
    const code = codeOf(error);
    const { display, tls } = this.#options;
    const failure = tls === null || code === undefined ? undefined : tlsFailure(this.#options, code);
    if (failure !== undefined) return this.end(failure);
    if (code === "ECONNREFUSED")
      return this.end(connectionError(`Nothing listens on ${display}: check Host and Port.`));
    if (!this.#reached) {
      return this.end(connectionError(`${display} could not be reached: check Host, Port and the network between.`));
    }
    // Only a TLS handshake stands between the dial and the first frame.
    if (this.#stage === "dialling") return this.end(connectionError(NOT_TLS));
    this.end(this.#stage === "greeting" ? new Unanswered() : connectionError(CLOSED));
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

/** A connection that is signed in and takes requests. `signal` ends the dial. */
export async function openConnection(
  options: ConnectionOptions,
  lookup: EgressLookup,
  signal: AbortSignal,
  { openMs = OPEN_MS, sessionMs = SESSION_MS }: OpenTimes = {},
): Promise<Connection> {
  if (signal.aborted) throw stopped(signal);
  refuseUnusable(options.tls);
  const connection = new ZookeeperConnection(options, lookup, sessionMs);
  const onAbort = (): void => connection.end(stopped(signal));
  const timer = setTimeout(() => connection.end(noAnswerIn(openMs)), openMs);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await connection.start();
    return connection;
  } catch (error) {
    connection.end(error as Error);
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

const STATE_WORD = "srvr";
const STATE_MS = 2_000;
const MAX_STATE = 16_384;

/**
 * The server's answer to `srvr` on a connection of its own, or an empty text where it gives none in time or one that
 * has no end. It is asked over the same address and TLS, and before any sign-in.
 */
export function askState(options: ConnectionOptions, lookup: EgressLookup, signal: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve("");
    const socket = dial(options, lookup);
    let answer = "";
    const done = (text: string): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(text);
    };
    const onAbort = (): void => done("");
    const timer = setTimeout(onAbort, STATE_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once(readyEvent(options), () => socket.write(STATE_WORD));
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
      if (answer.length > MAX_STATE) done("");
    });
    // Both stay for the life of the socket, so that a late error is never unhandled.
    socket.on("error", () => done(answer));
    socket.on("close", () => done(answer));
  });
}
