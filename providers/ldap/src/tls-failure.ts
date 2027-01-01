/**
 * What ended a TLS connection, read from the runtime's code and never from its text.
 */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import type { ConnectionOptions } from "./connection-options";
import { connectionError, LdapError } from "./errors";

/** What a port that does not speak TLS answers a TLS hello with, as Node and Bun name it. */
const PLAIN_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);

/** The server's word that it wants a client certificate, which TLS 1.3 and 1.2 say differently. */
const ASKS_FOR_CERTIFICATE = /ALERT_(?:CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE)$/;

/** A server of plain LDAP closes the connection at a TLS hello, which is no LDAP message. */
export const NOT_TLS =
  "The server closed the connection at the start of TLS. This port may be for plain LDAP: choose StartTLS, or the port 636.";

/**
 * The failure of a TLS connection that ended with `code`, or undefined where the code is none of TLS. A verification
 * result is OpenSSL's own name of it, without an ERR_ prefix, and the check of the name has a code of its own; any
 * other is the two sides not agreeing.
 */
export function tlsFailure({ display, tls }: ConnectionOptions, code: string): LdapError | undefined {
  if (tls?.cert === undefined && ASKS_FOR_CERTIFICATE.test(code)) {
    return new LdapError(
      "authentication",
      "The server asks for a client certificate. Give one under SSL / TLS, with its key.",
    );
  }
  if (PLAIN_CODES.has(code)) return connectionError(NOT_TLS);
  if (!isTlsFailureCode(code)) return undefined;
  if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") {
    return connectionError(`The certificate of ${display} is out of date, or not valid yet.`);
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || !code.startsWith("ERR_")) {
    return connectionError(
      `The certificate of ${display} could not be verified: check Host, and the CA certificate under SSL / TLS.`,
    );
  }
  return connectionError(
    tls?.cert === undefined
      ? `The TLS handshake with ${display} failed: the server refused it. It may ask for a client certificate.`
      : `The TLS handshake with ${display} failed: the server refused it. Check the client certificate and its key.`,
  );
}
