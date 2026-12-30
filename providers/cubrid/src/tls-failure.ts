/**
 * What ended a TLS connection, read from the runtime's code.
 */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import { connectionError, type CubridError } from "./errors";

const SERVER_WITHOUT_TLS =
  "The server does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use a port of a broker that does.";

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
 * word is a server that does not speak TLS, unless the connection carries a client certificate, whose refusal both
 * runtimes can report the same way.
 */
export function tlsFailure(endpoint: string, code: string | undefined, hasClientCertificate: boolean): CubridError {
  if (code !== undefined && PLAIN_LISTENER_CODES.has(code)) return connectionError(SERVER_WITHOUT_TLS);
  const isOfTls = code !== undefined && isTlsFailureCode(code);
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || (isOfTls && !code.startsWith("ERR_"))) {
    return connectionError(
      `${endpoint} presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.`,
    );
  }
  if (hasClientCertificate) {
    return connectionError(
      `${endpoint} refused the TLS connection: check the client certificate and key under SSL / TLS.`,
    );
  }
  return connectionError(
    isOfTls
      ? `The TLS connection to ${endpoint} failed: the server has no certificate that fits, or it takes only clients with a certificate, which is set under SSL / TLS.`
      : SERVER_WITHOUT_TLS,
  );
}
