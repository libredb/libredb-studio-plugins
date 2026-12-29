/**
 * How a message of the protocol reaches the server and its answer comes back: over TCP here, over HTTP in
 * `http-transport.ts`.
 *
 * With a login, HiveServer2 over TCP starts with SASL PLAIN and then puts a 4-byte length in front of every message.
 * Without one (NOSASL) it sends messages with no length, whose end `MessageScanner` finds. The bytes are read as they
 * come, by what waits for them, so nothing is kept that nothing asked for: bytes that arrive outside a call, or past
 * the end of an answer, end the connection.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { HiveEndpoint } from "./connection-options";
import { dial, type HiveSocket } from "./dial";
import {
  configError,
  connectionError,
  ConnectionLostError,
  HiveError,
  KERBEROS_ONLY,
  LOGIN_CLOSED,
  LOGIN_REFUSED,
  LOGIN_UNANSWERED,
  MalformedError,
  messageTooLarge,
  PORT_SPEAKS_HTTP,
  SERVER_EXPECTS_TLS,
  stopped,
  UnsentError,
} from "./errors";
import { createHttpTransport } from "./http-transport";
import { unlessStopped } from "./pause";
import { MessageScanner } from "./thrift/codec";

/** The most one message of the server may be. */
export const MESSAGE_MAX_BYTES = 32 * 1024 * 1024;
/** The most one message of a login may be. */
const LOGIN_MAX_BYTES = 64 * 1024;
/** How long a server has to answer a step of a login. */
export const LOGIN_TIMEOUT_MS = 8_000;

export interface ThriftTransport {
  /**
   * Sends `message` and answers the whole message that came back.
   *
   * @throws {UnsentError} At once, where the call is stopped while it waits for the calls before it or for its socket.
   */
  call(message: Buffer, signal: AbortSignal): Promise<Buffer>;
  /** Whether a call that was stopped still holds the transport, so that nothing more can be sent on it. */
  readonly held: boolean;
  readonly closed: boolean;
  close(): void;
}

/** Reads one answer from the chunks of a socket: undefined while it goes on. */
type Collector = (chunk: Buffer) => Buffer | undefined;

const HTTP_START = Buffer.from("HTTP", "latin1");
const TLS_ALERT = 0x15;

/** Refuses the start of an answer of another protocol by its name. */
function refuseOtherProtocol(start: Buffer): void {
  if (start.subarray(0, HTTP_START.length).equals(HTTP_START)) throw configError(PORT_SPEAKS_HTTP);
  if (start[0] === TLS_ALERT) throw connectionError(SERVER_EXPECTS_TLS);
}

/**
 * Reads `headBytes` bytes, then as many as `bodyBytes` reads from them, and answers all of them. The body is held in
 * the chunks it came in and joined once.
 */
function collectSized(headBytes: number, bodyBytes: (head: Buffer) => number): Collector {
  const chunks: Buffer[] = [];
  let have = 0;
  let want: number | undefined;
  return (chunk) => {
    chunks.push(chunk);
    have += chunk.length;
    if (want === undefined) {
      if (have < headBytes) return undefined;
      const start = Buffer.concat(chunks);
      refuseOtherProtocol(start);
      want = headBytes + bodyBytes(start);
    }
    if (have > want) throw new MalformedError();
    return have === want ? Buffer.concat(chunks) : undefined;
  };
}

/** One message behind its 4-byte length, which is not among the bytes answered. */
function collectFramed(): Collector {
  const collect = collectSized(4, (head) => {
    const length = head.readUInt32BE(0);
    if (length > MESSAGE_MAX_BYTES) throw messageTooLarge();
    return length;
  });
  return (chunk) => collect(chunk)?.subarray(4);
}

/** One message with no length in front. */
function collectUnframed(): Collector {
  const scanner = new MessageScanner(MESSAGE_MAX_BYTES);
  const chunks: Buffer[] = [];
  let have = 0;
  return (chunk) => {
    chunks.push(chunk);
    if (have < HTTP_START.length) refuseOtherProtocol(Buffer.concat(chunks));
    const end = scanner.feed(chunk);
    have += chunk.length;
    if (end === undefined) {
      if (have > MESSAGE_MAX_BYTES) throw messageTooLarge();
      return undefined;
    }
    if (end !== chunk.length) throw new MalformedError();
    return Buffer.concat(chunks);
  };
}

/** A SASL answer: its status, the length of its text, its text. */
function collectSasl(): Collector {
  return collectSized(5, (head) => {
    const length = head.readUInt32BE(1);
    if (length > LOGIN_MAX_BYTES) throw new MalformedError();
    return length;
  });
}

const SASL = Object.freeze({ start: 1, ok: 2, bad: 3, error: 4, complete: 5 });

function saslMessage(status: number, body: string): Buffer {
  const bytes = Buffer.from(body, "utf8");
  const head = Buffer.alloc(5);
  head.writeUInt8(status, 0);
  head.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([head, bytes]);
}

/** What the server's answer to a PLAIN login says. */
function readLogin(answer: Buffer): void {
  const status = answer.readUInt8(0);
  if (status === SASL.complete) return;
  if (status !== SASL.bad && status !== SASL.error) throw new MalformedError();
  if (/\bunsupported mechanism\b/i.test(answer.toString("latin1", 5))) throw configError(KERBEROS_ONLY);
  throw new HiveError("authentication", LOGIN_REFUSED);
}

/** What waits for the socket's next bytes. */
interface Waiting {
  readonly collect: Collector;
  resolve(answer: Buffer): void;
  reject(error: unknown): void;
}

class TcpTransport implements ThriftTransport {
  held = false;
  closed = false;
  private waiting: Waiting | undefined;
  /** Whether the server has sent anything yet. */
  private heard = false;
  /** Settles once every call before the next one did. */
  private turn: Promise<unknown> = Promise.resolve();
  private readonly framed: boolean;

  constructor(
    private readonly socket: HiveSocket,
    private readonly endpoint: HiveEndpoint,
  ) {
    this.framed = endpoint.auth === "password";
    socket.on("data", (chunk) => this.take(chunk));
    socket.on("error", () => this.end(new ConnectionLostError()));
    socket.on("close", () => this.end(new ConnectionLostError()));
  }

  async login(signal: AbortSignal): Promise<void> {
    if (!this.framed) return;
    const { user, password } = this.endpoint;
    const request = [saslMessage(SASL.start, "PLAIN"), saslMessage(SASL.ok, `\0${user}\0${password}`)];
    const time = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
    try {
      readLogin(await this.exchange(Buffer.concat(request), collectSasl(), AbortSignal.any([signal, time])));
    } catch (error) {
      this.close();
      if (time.aborted && !signal.aborted) throw configError(LOGIN_UNANSWERED);
      if (error instanceof ConnectionLostError && !this.heard) throw new HiveError("authentication", LOGIN_CLOSED);
      throw error;
    }
  }

  call(message: Buffer, signal: AbortSignal): Promise<Buffer> {
    const { turn } = this;
    const answer = this.sendAfter(turn, message, signal);
    const settled = answer.catch(() => {});
    // A call that was stopped while it waited has its answer before the calls it waited for have theirs.
    this.turn = turn.then(() => settled);
    return answer;
  }

  private async sendAfter(turn: Promise<unknown>, message: Buffer, signal: AbortSignal): Promise<Buffer> {
    await unlessStopped(turn, signal).catch(() => {});
    if (signal.aborted) throw new UnsentError(stopped(signal));
    if (!this.framed) return this.exchange(message, collectUnframed(), signal);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(message.length);
    return this.exchange(Buffer.concat([length, message]), collectFramed(), signal);
  }

  close(): void {
    this.end(new ConnectionLostError());
  }

  private exchange(request: Buffer, collect: Collector, signal: AbortSignal): Promise<Buffer> {
    if (this.closed || this.held) throw new ConnectionLostError();
    if (signal.aborted) throw stopped(signal);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        // The answer may still come, so the socket carries nothing more; it stays open until its owner has told the
        // server to stop.
        this.waiting = undefined;
        this.held = true;
        this.socket.pause();
        reject(stopped(signal));
      };
      const settle = (): void => signal.removeEventListener("abort", onAbort);
      this.waiting = {
        collect,
        resolve(answer) {
          settle();
          resolve(answer);
        },
        reject(error) {
          settle();
          reject(error);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.socket.write(request);
    });
  }

  private take(chunk: Buffer): void {
    if (this.closed || this.held) return;
    this.heard = true;
    const { waiting } = this;
    if (waiting === undefined) return this.end(new MalformedError());
    try {
      const answer = waiting.collect(chunk);
      if (answer === undefined) return;
      this.waiting = undefined;
      waiting.resolve(answer);
    } catch (error) {
      this.end(error);
    }
  }

  /** Closes the socket; `error` is the answer to the call that waits. */
  private end(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    const { waiting } = this;
    this.waiting = undefined;
    this.socket.destroy();
    waiting?.reject(error);
  }
}

/** A transport to `endpoint` that is logged in and ready for its first call. */
export async function connect(
  endpoint: HiveEndpoint,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<ThriftTransport> {
  if (endpoint.transport === "http") return createHttpTransport(endpoint, egress);
  const transport = new TcpTransport(await dial(endpoint, egress, signal), endpoint);
  await transport.login(signal);
  return transport;
}
