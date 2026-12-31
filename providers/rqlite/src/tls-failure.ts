/** What ended a TLS connection, read from the runtime's code. */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import { type RqliteError, unsent, unsettled } from "./errors";

/** What a port that does not speak TLS answers a TLS hello with, as Node and Bun name it. */
const PLAIN_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);

/** The server's word that it wants a client certificate, which TLS 1.3 and 1.2 say differently. */
const ASKS_FOR_CERTIFICATE = /ALERT_(?:CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE|BAD_CERTIFICATE)$/;
/** Its word that the one it was given is none it takes. */
const REFUSES_CERTIFICATE = /ALERT_(?:HANDSHAKE_FAILURE|(?:BAD|UNSUPPORTED)_CERTIFICATE|CERTIFICATE_\w+|UNKNOWN_CA)$/;

/**
 * What `code` says of a TLS connection, or undefined where it is none of TLS. A certificate that is refused, on either
 * side, can only end a handshake, so the server took no request. A record that cannot be read has the same codes in a
 * handshake and behind it, when a request may have been sent.
 */
export function tlsRefusal(code: string, hasCertificate: boolean): RqliteError | undefined {
  if (!hasCertificate && ASKS_FOR_CERTIFICATE.test(code)) {
    return unsent(
      "authentication",
      "The server asks for a client certificate (-http-verify-client). Give one under SSL / TLS.",
    );
  }
  if (hasCertificate && REFUSES_CERTIFICATE.test(code)) {
    return unsent("authentication", `The server refused the client certificate (${code}). Check it under SSL / TLS.`);
  }
  if (PLAIN_CODES.has(code)) {
    return unsettled(
      "connection",
      "The server does not speak TLS on this port. Set the SSL mode to disable, or start the node with -http-cert and -http-key.",
    );
  }
  if (!isTlsFailureCode(code)) return undefined;
  // A verification result is OpenSSL's own name of it, without an ERR_ prefix; the check of the name has its own code.
  return code === "ERR_TLS_CERT_ALTNAME_INVALID" || !code.startsWith("ERR_")
    ? unsent(
        "connection",
        `The server's certificate could not be verified (${code}). Check Host, and the CA certificate under SSL / TLS.`,
      )
    : unsettled("connection", `The TLS connection failed (${code}). Check the certificates under SSL / TLS.`);
}
