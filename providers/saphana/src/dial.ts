/**
 * The TCP socket a transport opens, and the only module of the package that imports node:net or node:tls.
 *
 * The call's egress service answers the lookup the socket dials through, so the address dialled is the address checked,
 * and its refusal is passed on as the very object. TLS is the SDK's `tlsConnectOptions` of the endpoint's material. One
 * attempt is made, and nothing is tried again in plain text after TLS failed.
 */
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { isTlsFailureCode, tlsConnectOptions } from "@libredb/provider-sdk/net";
import { displayed, type HanaEndpoint } from "./connection-options";
import { egressLookup } from "./egress";
import { connectionError, isEgressRefusal, stopped, TLS_UNANSWERED } from "./errors";
import { tlsFailure } from "./tls-failure";

/** How long a server has to finish the TLS handshake: one without TLS may go on waiting for the rest of a greeting. */
const HANDSHAKE_TIMEOUT_MS = 8_000;

/** The narrow socket interface: node's Socket and TLSSocket satisfy it as they are. */
export interface HanaSocket {
  write(data: Uint8Array): boolean;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  destroy(): unknown;
}

function codeOf(error: unknown): string | undefined {
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

/** A socket to `port` of the endpoint's host that is ready to write to, its TLS handshake done where it has one. */
export function dial(
  endpoint: HanaEndpoint,
  port: number,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<HanaSocket> {
  return new Promise((resolve, reject) => {
    const lookup = egressLookup(egress, endpoint.host);
    if (signal.aborted) throw stopped(signal);
    const { tls } = endpoint;
    const address = displayed(endpoint.host, port);
    const target = { host: endpoint.host, port, noDelay: true, lookup };
    const socket: Socket = tls === null ? netConnect(target) : tlsConnect({ ...target, ...tlsConnectOptions(tls) });
    let connected = false;
    let settled = false;
    let handshake: ReturnType<typeof setTimeout> | undefined;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(handshake);
      signal.removeEventListener("abort", onAbort);
      return true;
    };
    const ready = (): void => {
      if (settle()) resolve(socket);
    };
    const fail = (error: unknown): void => {
      if (!settle()) return;
      socket.destroy();
      reject(error);
    };
    const ended = (error: unknown): void => {
      if (isEgressRefusal(error)) return fail(error);
      const code = error === undefined ? undefined : codeOf(error);
      if (tls !== null && (connected || (code !== undefined && isTlsFailureCode(code)))) {
        return fail(tlsFailure(address, code, tls.cert !== undefined));
      }
      fail(
        connectionError(
          code === "ECONNREFUSED"
            ? `Nothing listens on ${address}: check Host and Port.`
            : `${address} could not be reached: check Host, Port and the network between.`,
        ),
      );
    };
    const onAbort = (): void => fail(stopped(signal));
    socket.on("connect", () => {
      connected = true;
      if (tls === null) return ready();
      if (!settled) handshake = setTimeout(() => fail(connectionError(TLS_UNANSWERED)), HANDSHAKE_TIMEOUT_MS);
    });
    if (tls !== null) socket.on("secureConnect", ready);
    // Both stay after the dial settled, so a late error is never unhandled; the transport adds its own.
    socket.on("error", ended);
    socket.on("close", () => ended(undefined));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
