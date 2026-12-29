/**
 * What ended a TLS connection, read from the runtime's code.
 */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import {
  certificateUntrusted,
  clientCertificateRefused,
  handshakeRefused,
  MalformedError,
  type RedshiftError,
} from "./errors";

/** What the runtimes say of bytes that are no TLS, behind a server's word that it speaks it. */
const NOT_TLS_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);

/**
 * The failure of a TLS connection to `endpoint` that ended with `code`, or that the server closed in the handshake where
 * there is none. A certificate verification result is a TLS failure code without an ERR_ prefix, OpenSSL's own name of
 * it, and the check of the name has a code of its own. An alert is the server refusing the connection. Both runtimes can
 * report a refused client certificate as a close with no word.
 */
export function tlsFailure(endpoint: string, code: string | undefined, hasClientCertificate: boolean): RedshiftError {
  if (code !== undefined) {
    if (NOT_TLS_CODES.has(code)) return new MalformedError();
    if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || (isTlsFailureCode(code) && !code.startsWith("ERR_"))) {
      return certificateUntrusted(endpoint);
    }
  }
  return hasClientCertificate ? clientCertificateRefused(endpoint) : handshakeRefused(endpoint);
}
