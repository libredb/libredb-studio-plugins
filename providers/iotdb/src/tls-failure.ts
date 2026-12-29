/**
 * What ended a TLS connection, read from the runtime's code. Under TLS 1.3 the server's refusal of a client without a
 * certificate can come after the handshake, in the place of the first answer.
 */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import type { Endpoint } from "./connection-options";
import {
  certificateUntrusted,
  CLIENT_CERTIFICATE_WANTED,
  clientCertificateRefused,
  CLOSED_UNANSWERED,
  connectionError,
  ConnectionLostError,
  SERVER_WITHOUT_TLS,
  TLS_CLOSED,
  type IotdbError,
} from "./errors";

/** What a listener without TLS answers a TLS hello with, as Node and Bun name it. */
const PLAIN_LISTENER_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);

/** The end of the code of the alert a server sends that got no client certificate, which each runtime starts its way. */
const CERTIFICATE_REQUIRED = "_ALERT_CERTIFICATE_REQUIRED";

/**
 * The failure of a TLS connection to `endpoint` that ended with `code`, or that the server closed in the handshake where
 * there is none. A certificate verification result is a TLS failure code without an ERR_ prefix, OpenSSL's own name of
 * it, and the check of the name has a code of its own. An alert is the server refusing the connection. A close with no
 * word is probably a server that does not speak TLS, unless the connection carries a client certificate, whose refusal
 * both runtimes can report the same way.
 */
export function tlsFailure(endpoint: string, code: string | undefined, hasClientCertificate: boolean): IotdbError {
  if (code !== undefined) {
    if (PLAIN_LISTENER_CODES.has(code)) return connectionError(SERVER_WITHOUT_TLS);
    if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || (isTlsFailureCode(code) && !code.startsWith("ERR_"))) {
      return certificateUntrusted(endpoint);
    }
    if (code.endsWith(CERTIFICATE_REQUIRED)) return connectionError(CLIENT_CERTIFICATE_WANTED);
    if (isTlsFailureCode(code)) return clientCertificateRefused(endpoint);
  }
  return hasClientCertificate ? clientCertificateRefused(endpoint) : connectionError(TLS_CLOSED);
}

/** The failure of a connection that ended after it stood and before the server's first answer. */
export function unansweredFailure({ display, tls }: Endpoint, code: string | undefined): IotdbError {
  if (tls === null) return connectionError(CLOSED_UNANSWERED);
  if (code === undefined || !isTlsFailureCode(code)) return new ConnectionLostError();
  return tlsFailure(display, code, tls.cert !== undefined);
}
