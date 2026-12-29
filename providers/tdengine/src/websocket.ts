/**
 * The client side of a WebSocket (RFC 6455) over a socket that is already open: the upgrade, whole messages in and
 * out, pings answered and every length checked before anything is kept for it. It knows nothing of the server behind
 * it: the address, the bounds and what each failure says come from the caller.
 *
 * Messages are read one at a time. While one is held that nobody has asked for, the socket is paused and nothing more
 * is parsed. The first failure ends the connection, and every later call answers that same failure.
 */
import { createHash, randomBytes } from "node:crypto";
import { ByteQueue } from "./byte-queue";
import type { DialedSocket } from "./dial";

/** What the accept value of an upgrade is made with, by the RFC. */
const ACCEPT_SUFFIX = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HEAD_END = "\r\n\r\n";
const MAX_CONTROL_BYTES = 125;

const CONTINUATION = 0;
const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

/** The request of the upgrade: `host` as its header writes it. */
export interface WebSocketRequest {
  readonly host: string;
  readonly path: string;
  readonly userAgent: string;
}

export interface WebSocketBounds {
  readonly headBytes: number;
  readonly headTimeoutMs: number;
  readonly textBytes: number;
  readonly binaryBytes: number;
}

/** What each way a connection can end is told as. */
export interface WebSocketFailures {
  /** The server took no upgrade: the status it answered, or undefined for an answer that is no HTTP or no upgrade. */
  refused(status: number | undefined): Error;
  /** The server did not answer the upgrade in time. */
  silent(): Error;
  /** A frame the RFC does not allow, or a text that is not UTF-8. */
  unreadable(): Error;
  /** A message over its bound. */
  tooLarge(): Error;
  /** The server closed the connection, or the network did. */
  lost(): Error;
}

export interface WebSocketOptions {
  readonly request: WebSocketRequest;
  readonly bounds: WebSocketBounds;
  readonly failures: WebSocketFailures;
}

export type Message = { readonly text: string } | { readonly binary: Buffer };

export interface WebSocketConnection {
  /** Answers once the server took the upgrade. */
  readonly ready: Promise<void>;
  /** The next whole message; one call at a time. */
  next(): Promise<Message>;
  text(body: string): void;
  binary(body: Uint8Array): void;
  /** Ends the connection; `reason` is what every call answers from then on. */
  end(reason: Error): void;
}

interface Waiter {
  resolve(message: Message): void;
  reject(error: Error): void;
}

interface Frame {
  readonly final: boolean;
  readonly opcode: number;
  readonly length: number;
}

/** The status of an answer's head, or undefined where it is none, and whether it takes the upgrade of `key`. */
function readHead(head: string, key: string): { readonly status: number | undefined; readonly upgraded: boolean } {
  const [first = "", ...lines] = head.split("\r\n");
  const status = /^HTTP\/1\.1 (\d{3})(?: |$)/.exec(first)?.[1];
  const accept = createHash("sha1").update(`${key}${ACCEPT_SUFFIX}`).digest("base64");
  const accepts = lines.flatMap((line) => /^sec-websocket-accept:[ \t]*(\S*)[ \t]*$/i.exec(line)?.[1] ?? []);
  return {
    status: status === undefined ? undefined : Number(status),
    upgraded: status === "101" && accepts.length === 1 && accepts[0] === accept,
  };
}

/** A frame as a client sends it: whole and masked. */
function frameOf(opcode: number, body: Uint8Array): Buffer {
  const { length } = body;
  const extra = length < 126 ? 0 : length < 65_536 ? 2 : 8;
  const frame = Buffer.alloc(2 + extra + 4 + length);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | (extra === 0 ? length : extra === 2 ? 126 : 127);
  if (extra === 2) frame.writeUInt16BE(length, 2);
  if (extra === 8) frame.writeBigUInt64BE(BigInt(length), 2);
  const mask = randomBytes(4);
  const start = 2 + extra + 4;
  frame.set(mask, start - 4);
  for (let at = 0; at < length; at += 1) frame[start + at] = body[at]! ^ mask[at & 3]!;
  return frame;
}

/** Asks for the upgrade on `socket`, which the connection owns from then on, and reads what follows. */
export function openWebSocket(
  socket: DialedSocket,
  { request, bounds, failures }: WebSocketOptions,
): WebSocketConnection {
  const key = randomBytes(16).toString("base64");
  const received = new ByteQueue();
  let upgraded = false;
  let failure: Error | undefined;
  let waiter: Waiter | undefined;
  let held: Message | undefined;
  /** The head of a frame whose body has not come whole. */
  let frame: Frame | undefined;
  /** The message whose frames are still coming. */
  let started: { readonly opcode: number; readonly parts: ByteQueue } | undefined;
  /** Whether the socket took the last frame at once; while it did not, a ping is passed over. */
  let flowing = true;

  const { promise: ready, resolve: taken, reject: refused } = Promise.withResolvers<void>();
  // Who opens the connection waits for it; this keeps an end before that from being unhandled.
  ready.catch(() => {});

  const end = (reason: Error): void => {
    if (failure !== undefined) return;
    failure = reason;
    clearTimeout(timer);
    held = undefined;
    started = undefined;
    socket.destroy();
    refused(reason);
    waiter?.reject(reason);
    waiter = undefined;
  };
  const timer = setTimeout(() => end(failures.silent()), bounds.headTimeoutMs);

  const send = (opcode: number, body: Uint8Array): void => {
    if (failure !== undefined) throw failure;
    flowing = socket.write(frameOf(opcode, body));
  };

  const textOf = (body: Buffer): string => {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
    } catch {
      throw failures.unreadable();
    }
  };

  const deliver = (opcode: number, body: Buffer): void => {
    const message = opcode === BINARY ? { binary: body } : { text: textOf(body) };
    if (waiter === undefined) {
      held = message;
      socket.pause();
      return;
    }
    const { resolve } = waiter;
    waiter = undefined;
    resolve(message);
  };

  /** Reads the head of the next frame, or answers undefined while it has not come whole. */
  const readFrame = (): Frame | undefined => {
    if (received.length < 2) return undefined;
    const [first, second] = received.peek(2) as unknown as [number, number];
    const short = second & 0x7f;
    const opcode = first & 0x0f;
    const final = (first & 0x80) !== 0;
    const control = opcode >= CLOSE;
    const known = [CONTINUATION, TEXT, BINARY, CLOSE, PING, PONG].includes(opcode);
    if ((first & 0x70) !== 0 || (second & 0x80) !== 0 || !known) throw failures.unreadable();
    if (control && (!final || short > MAX_CONTROL_BYTES)) throw failures.unreadable();
    if (!control && (opcode === CONTINUATION) !== (started !== undefined)) throw failures.unreadable();
    const extra = short < 126 ? 0 : short === 126 ? 2 : 8;
    if (received.length < 2 + extra) return undefined;
    const head = received.take(2 + extra);
    const length = extra === 0 ? short : extra === 2 ? head.readUInt16BE(2) : Number(head.readBigUInt64BE(2));
    if (!control) {
      const most = (started?.opcode ?? opcode) === TEXT ? bounds.textBytes : bounds.binaryBytes;
      if ((started?.parts.length ?? 0) + length > most) throw failures.tooLarge();
    }
    return { final, opcode, length };
  };

  const takeFrame = ({ final, opcode, length }: Frame): void => {
    const body = received.take(length);
    if (opcode === CLOSE) return end(failures.lost());
    if (opcode === PING) {
      if (flowing) send(PONG, body);
      return;
    }
    if (opcode === PONG) return;
    if (started === undefined && final) return deliver(opcode, body);
    started ??= { opcode, parts: new ByteQueue() };
    started.parts.push(body);
    if (!final) return;
    const whole = started;
    started = undefined;
    deliver(whole.opcode, whole.parts.take(whole.parts.length));
  };

  const readUpgrade = (): boolean => {
    const seen = received.peek(Math.min(received.length, bounds.headBytes)).toString("latin1");
    const headEnd = seen.indexOf(HEAD_END);
    if (headEnd === -1) {
      if (received.length >= bounds.headBytes) throw failures.refused(undefined);
      return false;
    }
    const head = readHead(seen.slice(0, headEnd), key);
    if (!head.upgraded) throw failures.refused(head.status === 101 ? undefined : head.status);
    received.take(headEnd + HEAD_END.length);
    upgraded = true;
    clearTimeout(timer);
    taken();
    return true;
  };

  const readsOn = (): boolean => failure === undefined && held === undefined;

  /** Reads on in what has come, until a message is held that nobody asked for or more bytes are needed. */
  const readOn = (): void => {
    try {
      if (!upgraded && !readUpgrade()) return;
      while (readsOn()) {
        frame ??= readFrame();
        if (frame === undefined || received.length < frame.length) return;
        const whole = frame;
        frame = undefined;
        takeFrame(whole);
      }
    } catch (error) {
      end(error as Error);
    }
  };

  socket.on("data", (chunk) => {
    if (failure !== undefined) return;
    received.push(chunk);
    readOn();
  });
  socket.on("drain", () => {
    flowing = true;
  });
  // Both stay after the end, so a late error of the socket is never unhandled.
  socket.on("error", () => end(failures.lost()));
  socket.on("close", () => end(failures.lost()));
  socket.write(
    Buffer.from(
      `GET ${request.path} HTTP/1.1\r\nHost: ${request.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: ${request.userAgent}${HEAD_END}`,
      "latin1",
    ),
  );

  return {
    ready,
    next() {
      if (failure !== undefined) return Promise.reject(failure);
      if (held !== undefined) {
        const message = held;
        held = undefined;
        socket.resume();
        return Promise.resolve(message);
      }
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        readOn();
      });
    },
    text: (body) => send(TEXT, Buffer.from(body, "utf8")),
    binary: (body) => send(BINARY, body),
    end,
  };
}
