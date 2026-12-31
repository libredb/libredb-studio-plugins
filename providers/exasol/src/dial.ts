/**
 * The one TCP socket a session opens, always under TLS, and the only module of the package that imports node:tls.
 *
 * The call's egress service answers the lookup the socket dials through, so the address dialled is the address checked,
 * and its refusal is passed on as the very object. TLS is the SDK's `tlsConnectOptions` of the endpoint's material. One
 * attempt is made, and nothing is tried again in plain text.
 */
import { connect } from "node:tls";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { isTlsFailureCode, tlsConnectOptions } from "@libredb/provider-sdk/net";
import type { Endpoint } from "./connection-options";
import { egressLookup } from "./egress";
import { connectionError, isEgressRefusal, SERVER_WITHOUT_TLS, stopped } from "./errors";
import { tlsFailure } from "./tls-failure";

/** How long a server has to take the connection, and again to finish the TLS handshake. */
const STEP_TIMEOUT_MS = 8_000;

/** The narrow socket interface: node's TLSSocket satisfies it as it is. */
export interface DialedSocket {
  write(data: Uint8Array): boolean;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "drain", listener: () => void): unknown;
  pause(): unknown;
  resume(): unknown;
  destroy(): unknown;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** A socket to `endpoint` whose TLS handshake is done. */
export function dial(endpoint: Endpoint, egress: SocketEgress | undefined, signal: AbortSignal): Promise<DialedSocket> {
  return new Promise((resolve, reject) => {
    const lookup = egressLookup(egress, endpoint.host);
    if (signal.aborted) throw stopped(signal);
    const unreached = `${endpoint.display} could not be reached: check Host, Port and the network between.`;
    const { host, port, tls, display } = endpoint;
    const socket = connect({ host, port, lookup, ...tlsConnectOptions(tls) });
    socket.setNoDelay(true);
    let connected = false;
    let settled = false;
    let step: ReturnType<typeof setTimeout> | undefined;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(step);
      signal.removeEventListener("abort", onAbort);
      return true;
    };
    const fail = (error: unknown): void => {
      if (!settle()) return;
      socket.destroy();
      reject(error);
    };
    const ended = (error: unknown): void => {
      if (isEgressRefusal(error)) return fail(error);
      const code = codeOf(error);
      if (connected || (code !== undefined && isTlsFailureCode(code))) return fail(tlsFailure(display, error, code));
      fail(
        connectionError(code === "ECONNREFUSED" ? `Nothing listens on ${display}: check Host and Port.` : unreached),
      );
    };
    const onAbort = (): void => fail(stopped(signal));
    socket.on("connect", () => {
      connected = true;
      if (settled) return;
      clearTimeout(step);
      step = setTimeout(() => fail(connectionError(SERVER_WITHOUT_TLS)), STEP_TIMEOUT_MS);
    });
    socket.on("secureConnect", () => {
      if (settle()) resolve(socket);
    });
    // Both stay after the dial settled, so a late error is never unhandled; the transport adds its own.
    socket.on("error", ended);
    socket.on("close", () => ended(undefined));
    signal.addEventListener("abort", onAbort, { once: true });
    step = setTimeout(() => fail(connectionError(unreached)), STEP_TIMEOUT_MS);
  });
}
