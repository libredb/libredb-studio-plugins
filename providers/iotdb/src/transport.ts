/**
 * Frames over a socket that is already open: each message is a length of four bytes and its body. One request is out
 * at a time, so the next frame is its answer. It knows nothing of what a body holds.
 *
 * A request leaves in pieces, each handed to the socket once the one before it was taken. The server acts on a whole
 * frame alone, so a connection that ends before the last piece was handed over has carried nothing out.
 */
import { ByteQueue } from "./byte-queue";
import type { DialedSocket } from "./dial";

const LENGTH_BYTES = 4;
/** The most of a request that is handed to the socket at once. */
const PIECE_BYTES = 65_536;

export interface TransportFailures {
  /** A first answer whose length, its first four bytes, no answer of the server has. */
  foreign(length: number): Error;
  /** A later answer larger than the bound. */
  tooLarge(): Error;
  /** A frame with a negative length, or one nobody asked for. */
  unreadable(): Error;
  /** The connection ended by itself, with the runtime's code where there is one. */
  lost(code: string | undefined, answered: boolean): Error;
}

export interface TransportOptions {
  readonly maxFrameBytes: number;
  readonly failures: TransportFailures;
}

export interface Transport {
  /** Sends one body and answers the next one; `onSent` is called as the last of it is handed to the socket. */
  request(body: Buffer, onSent?: () => void): Promise<Buffer>;
  /** Ends the connection at once; `reason` is what every call answers from then on. */
  end(reason: Error): void;
  /** Ends the connection behind these last bodies, whose answers nobody reads, within `graceMs`. */
  endAfter(bodies: readonly Buffer[], reason: Error, graceMs: number): void;
}

interface Waiter {
  resolve(body: Buffer): void;
  reject(error: Error): void;
}

function frameOf(body: Buffer): Buffer {
  const frame = Buffer.alloc(LENGTH_BYTES + body.length);
  frame.writeInt32BE(body.length);
  body.copy(frame, LENGTH_BYTES);
  return frame;
}

/** Reads and writes frames on `socket`, which the transport owns from then on. */
export function openTransport(socket: DialedSocket, { maxFrameBytes, failures }: TransportOptions): Transport {
  const received = new ByteQueue();
  /** The length of the frame whose body has not come whole. */
  let wanted: number | undefined;
  let answered = false;
  let failure: Error | undefined;
  let waiter: Waiter | undefined;
  /** Rejects the request that waits for the socket, or for its answer. */
  let drop: ((error: Error) => void) | undefined;

  const fail = (reason: Error): boolean => {
    if (failure !== undefined) return false;
    failure = reason;
    waiter = undefined;
    drop?.(reason);
    drop = undefined;
    return true;
  };
  const end = (reason: Error): void => {
    if (fail(reason)) socket.destroy();
  };

  const readLength = (): number => {
    const length = received.take(LENGTH_BYTES).readInt32BE();
    if (length < 0 || length > maxFrameBytes) {
      throw answered ? (length < 0 ? failures.unreadable() : failures.tooLarge()) : failures.foreign(length);
    }
    return length;
  };

  socket.on("data", (chunk) => {
    if (failure !== undefined) return;
    received.push(chunk);
    if (wanted === undefined && received.length < LENGTH_BYTES) return;
    try {
      wanted ??= readLength();
      if (waiter === undefined) throw answered ? failures.unreadable() : failures.foreign(wanted);
      if (received.length < wanted) return;
      // Nothing may stand behind an answer, since nothing else was asked.
      if (received.length > wanted) throw failures.unreadable();
    } catch (error) {
      return end(error as Error);
    }
    const { resolve } = waiter;
    const body = received.take(wanted);
    waiter = undefined;
    drop = undefined;
    wanted = undefined;
    answered = true;
    resolve(body);
  });
  // Both stay after the end, so a late error of the socket is never unhandled.
  socket.on("error", (error) => {
    const { code } = error as { readonly code?: unknown };
    end(failures.lost(typeof code === "string" ? code : undefined, answered));
  });
  socket.on("close", () => end(failures.lost(undefined, answered)));

  return {
    request(body, onSent) {
      if (failure !== undefined) return Promise.reject(failure);
      return new Promise<Buffer>((resolve, reject) => {
        const frame = frameOf(body);
        drop = reject;
        const send = (at: number): void => {
          if (failure !== undefined) return;
          const next = at + PIECE_BYTES;
          if (next < frame.length) {
            socket.write(frame.subarray(at, next), (error) => {
              // The socket's own event tells of the failure.
              if (error === undefined || error === null) send(next);
            });
            return;
          }
          waiter = { resolve, reject };
          onSent?.();
          socket.write(frame.subarray(at));
        };
        send(0);
      });
    },
    end,
    endAfter(bodies, reason, graceMs) {
      if (!fail(reason)) return;
      const time = setTimeout(() => socket.destroy(), graceMs);
      socket.on("close", () => clearTimeout(time));
      socket.end(Buffer.concat(bodies.map(frameOf)));
    },
  };
}
