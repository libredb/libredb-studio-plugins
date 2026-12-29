/**
 * The TCP socket a session opens, and the only module of the package that imports node:net or node:tls.
 *
 * The call's egress service answers the lookup the socket dials through, so the address dialled is the address checked,
 * and its refusal is passed on as the very object. With TLS the server is asked for it first, in one message of the
 * protocol, and answers with one byte. A server that says no ends the attempt: nothing is ever signed in in plain text
 * where TLS was asked for. Bytes behind that one byte would be read as sent under TLS though nothing protected them, so
 * they end it too.
 */
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { isTlsFailureCode, tlsConnectOptions, type TlsMaterial } from "@libredb/provider-sdk/net";
import { displayed, type RedshiftEndpoint } from "./connection-options";
import { egressLookup } from "./egress";
import {
  CLOSED_AT_START,
  connectionError,
  isEgressRefusal,
  MalformedError,
  NO_ANSWER,
  SERVER_WITHOUT_TLS,
  stopped,
} from "./errors";
import { tlsFailure } from "./tls-failure";
import { SSL_REQUEST } from "./wire";

/** How long a server has to answer the first message, and to finish the TLS handshake behind it. */
export const FIRST_ANSWER_MS = 20_000;
const KEEP_ALIVE_MS = 30_000;

/** The narrow socket interface: node's Socket and TLSSocket satisfy it as they are. */
export interface WireSocket {
  write(data: Uint8Array): boolean;
  end(): unknown;
  pause(): unknown;
  resume(): unknown;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  destroy(): unknown;
}

const YES = 0x53;
const NO = 0x4e;

function codeOf(error: unknown): string | undefined {
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

/** A socket to the endpoint that is ready to write to, its TLS handshake done where it has one. */
export function dial(
  endpoint: RedshiftEndpoint,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<WireSocket> {
  return new Promise((resolve, reject) => {
    const { host, port, tls } = endpoint;
    const lookup = egressLookup(egress, host);
    if (signal.aborted) throw stopped(signal);
    const address = displayed(host, port);
    const plain: Socket = netConnect({ host, port, noDelay: true, lookup });
    let stage: "connect" | "ask" | "handshake" = "connect";
    let socket = plain;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      return true;
    };
    const ready = (): void => {
      if (settle()) resolve(socket);
    };
    const fail = (error: unknown): void => {
      if (!settle()) return;
      plain.destroy();
      socket.destroy();
      reject(error);
    };
    const ended = (error: unknown): void => {
      if (isEgressRefusal(error)) return fail(error);
      const code = error === undefined ? undefined : codeOf(error);
      if (tls !== null && (stage === "handshake" || (code !== undefined && isTlsFailureCode(code)))) {
        return fail(tlsFailure(address, code, tls.cert !== undefined));
      }
      if (stage === "ask") return fail(connectionError(CLOSED_AT_START));
      fail(
        connectionError(
          code === "ECONNREFUSED"
            ? `Nothing listens on ${address}: check Host and Port.`
            : `${address} could not be reached: check Host, Port and the network between.`,
        ),
      );
    };
    const onAbort = (): void => fail(stopped(signal));
    const protect = (material: TlsMaterial): void => {
      stage = "handshake";
      socket = tlsConnect({ socket: plain, ...tlsConnectOptions(material) });
      socket.on("secureConnect", ready);
      socket.on("error", ended);
      socket.on("close", () => ended(undefined));
    };
    plain.on("connect", () => {
      plain.setKeepAlive(true, KEEP_ALIVE_MS);
      if (tls === null) return ready();
      if (settled) return;
      stage = "ask";
      timer = setTimeout(() => fail(connectionError(NO_ANSWER)), FIRST_ANSWER_MS);
      plain.once("data", (answer: Buffer) => {
        if (settled) return;
        if (answer.length === 1 && answer[0] === YES) return protect(tls);
        fail(answer.length === 1 && answer[0] === NO ? connectionError(SERVER_WITHOUT_TLS) : new MalformedError());
      });
      plain.write(SSL_REQUEST);
    });
    // Both stay after the dial settled, so a late error is never unhandled; the session adds its own.
    plain.on("error", ended);
    plain.on("close", () => ended(undefined));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
