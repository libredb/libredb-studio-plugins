/**
 * What ended a TLS connection, read from the runtime's code.
 */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import {
  certificateUntrusted,
  clientCertificateRefused,
  connectionError,
  handshakeRefused,
  type HanaError,
  SERVER_WITHOUT_TLS,
} from "./errors";

/** What a listener without TLS answers a TLS hello with, as Node and Bun name it. */
const PLAIN_LISTENER_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);

/**
 * The failure of a TLS connection to `endpoint` that ended with `code`, or that the server closed in the handshake where
 * there is none. A certificate verification result is a TLS failure code without an ERR_ prefix, OpenSSL's own name of
 * it, and the check of the name has a code of its own. An alert is the server refusing the connection. A close with no
 * word is a server that does not speak TLS, as a HANA port of another kind may answer a TLS hello, unless
 * the connection carries a client certificate, whose refusal both runtimes can report the same way.
 */
export function tlsFailure(endpoint: string, code: string | undefined, hasClientCertificate: boolean): HanaError {
  if (code !== undefined) {
    if (PLAIN_LISTENER_CODES.has(code)) return connectionError(SERVER_WITHOUT_TLS);
    if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || (isTlsFailureCode(code) && !code.startsWith("ERR_"))) {
      return certificateUntrusted(endpoint);
    }
    if (isTlsFailureCode(code)) {
      return hasClientCertificate ? clientCertificateRefused(endpoint) : handshakeRefused(endpoint);
    }
  }
  return hasClientCertificate ? clientCertificateRefused(endpoint) : connectionError(SERVER_WITHOUT_TLS);
}
