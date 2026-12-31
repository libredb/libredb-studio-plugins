/**
 * The sockets to a broker, and the only module of the package that imports node:net or node:tls.
 *
 * Every socket starts with ten bytes in plain text, which the broker answers with one number. TLS begins behind them,
 * on the same socket. The call's egress service answers the lookup each socket dials through, so the address dialled is
 * the address checked, and its refusal is passed on as the very object. One attempt is made, and nothing is tried again
 * in plain text after TLS failed.
 */
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { type TlsMaterial, tlsConnectOptions } from "@libredb/provider-sdk/net";
import { i32 } from "./codec";
import { type CubridEndpoint, displayed } from "./connection-options";
import { egressLookup } from "./egress";
import {
  CLOSED_WHILE_OPENING,
  configError,
  connectionError,
  isEgressRefusal,
  NO_ANSWER,
  NOT_A_BROKER,
  stopped,
  TLS_UNANSWERED,
} from "./errors";
import { greetingFailure } from "./server-failure";
import { tlsFailure } from "./tls-failure";

/** How long the server has to answer each step of the opening. */
export const STEP_TIMEOUT_MS = 8_000;

/** The kind of the client, the version of the protocol behind its mark, and what the client knows of errors. */
const CLIENT = Object.freeze([3, 0x40 | 12, 0xc0, 0, 0]);
const LAST_PORT = 65_535;

/** The narrow socket interface of a connection: node's Socket and TLSSocket satisfy it as they are. */
export interface CubridSocket {
  write(data: Uint8Array): boolean;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  destroy(): unknown;
}

/** A socket the broker is ready to sign a user in on. */
export interface Dialled {
  readonly socket: CubridSocket;
  /** The port of this side, which the broker tells the clients of one address apart by. */
  readonly localPort: number;
}

/** What may end a step of the opening beside its answer. */
interface Step {
  readonly signal: AbortSignal;
  /** Why the step failed where its time is over. */
  readonly late: () => Error;
  /** Why it failed where the socket ended, with its error where it had one. */
  readonly ended: (error: Error | undefined) => unknown;
}

/** What `begin` settles with. Where the step fails in any way, the socket is destroyed. */
function step<T>(
  socket: Socket,
  { signal, late, ended }: Step,
  begin: (resolve: (value: T) => void, reject: (error: unknown) => void) => () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const settle = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.off("error", onEnd);
      socket.off("close", onEnd);
      undo();
    };
    const fail = (error: unknown): void => {
      settle();
      socket.destroy();
      reject(error);
    };
    const onAbort = (): void => fail(stopped(signal));
    const onEnd = (error?: Error | boolean): void => fail(ended(error instanceof Error ? error : undefined));
    const timer = setTimeout(() => fail(late()), STEP_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("error", onEnd);
    socket.on("close", onEnd);
    const undo = begin((value) => {
      settle();
      resolve(value);
    }, fail);
    if (signal.aborted) onAbort();
  });
}

function codeOf(error: Error | undefined): string | undefined {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

function connect(host: string, port: number, egress: SocketEgress | undefined, signal: AbortSignal): Promise<Socket> {
  const lookup = egressLookup(egress, host);
  if (signal.aborted) throw stopped(signal);
  const address = displayed(host, port);
  const unreachable = (): Error =>
    connectionError(`${address} could not be reached: check Host, Port and the network between.`);
  const socket = netConnect({ host, port, noDelay: true, lookup });
  // It stays, so an error behind a step is never unhandled; each step and the transport add their own.
  socket.on("error", () => {});
  const ended = (error: Error | undefined): unknown => {
    if (isEgressRefusal(error)) return error;
    return codeOf(error) === "ECONNREFUSED"
      ? connectionError(`Nothing listens on ${address}: check Host and Port.`)
      : unreachable();
  };
  return step(socket, { signal, late: unreachable, ended }, (resolve) => {
    const onConnect = (): void => resolve(socket);
    socket.on("connect", onConnect);
    return () => socket.off("connect", onConnect);
  });
}

/** The number the broker answers `words` with. */
function ask(socket: Socket, words: Buffer, signal: AbortSignal): Promise<number> {
  const rules: Step = {
    signal,
    late: () => connectionError(NO_ANSWER),
    ended: () => connectionError(CLOSED_WHILE_OPENING),
  };
  return step(socket, rules, (resolve, reject) => {
    const held: number[] = [];
    const onData = (chunk: Buffer): void => {
      // The broker says no more than four bytes before it is spoken to again.
      if (held.length + chunk.length > 4) return reject(connectionError(NOT_A_BROKER));
      held.push(...chunk);
      if (held.length === 4) resolve(Buffer.from(held).readInt32BE());
    };
    socket.on("data", onData);
    socket.write(words);
    return () => socket.off("data", onData);
  });
}

/** TLS on `plain`, to whose end the package has said nothing but its greeting. */
function secure(plain: Socket, tls: TlsMaterial, address: string, signal: AbortSignal): Promise<Socket> {
  const socket = tlsConnect({ socket: plain, ...tlsConnectOptions(tls) });
  socket.on("error", () => {});
  const rules: Step = {
    signal,
    late: () => connectionError(TLS_UNANSWERED),
    ended: (error) => tlsFailure(address, codeOf(error), tls.cert !== undefined),
  };
  const secured = step<Socket>(socket, rules, (resolve) => {
    const onSecure = (): void => resolve(socket);
    socket.on("secureConnect", onSecure);
    return () => socket.off("secureConnect", onSecure);
  });
  // The socket under a TLS one that failed is not always closed with it.
  return secured.catch((error: unknown) => {
    plain.destroy();
    throw error;
  });
}

/** The endpoint's broker, which hands the client to a process of its own: on the same socket, or on another port. */
export async function dial(
  endpoint: CubridEndpoint,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<Dialled> {
  const { host, tls, tunnelled } = endpoint;
  let { port } = endpoint;
  let socket = await connect(host, port, egress, signal);
  const greeting = Buffer.concat([Buffer.from(tls === null ? "CUBRK" : "CUBRS"), Buffer.from(CLIENT)]);
  const answer = await ask(socket, greeting, signal);
  if (answer !== 0) {
    socket.destroy();
    if (answer < 0 || answer > LAST_PORT) throw greetingFailure(answer, tls !== null);
    port = answer;
    if (tunnelled) {
      throw configError(
        `This broker hands connections over to port ${port}, which the SSH tunnel does not reach. Nothing was signed in.`,
      );
    }
    socket = await connect(host, port, egress, signal);
  }
  const localPort = socket.localPort ?? 0;
  return { socket: tls === null ? socket : await secure(socket, tls, displayed(host, port), signal), localPort };
}

/**
 * Asks the broker to end the statement that its process `processId` runs for the client at `localPort`, and answers its
 * number. The broker takes this in plain text alone, and it carries nothing that signs anybody in.
 */
export async function askToStop(
  { host, port }: CubridEndpoint,
  egress: SocketEgress | undefined,
  { processId, localPort }: { readonly processId: number; readonly localPort: number },
  signal: AbortSignal,
): Promise<number> {
  const socket = await connect(host, port, egress, signal);
  try {
    const place = Buffer.alloc(4);
    place.writeUInt16BE(localPort);
    return await ask(socket, Buffer.concat([Buffer.from("QC"), i32(processId), place]), signal);
  } finally {
    socket.destroy();
  }
}
