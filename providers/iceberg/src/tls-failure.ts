/** What ended a TLS connection, read from the runtime's code. */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import type { IcebergErrorKind } from "./errors";

/** What a port that does not speak TLS answers a TLS hello with, as Node and Bun name it. */
const PLAIN_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);

/** The server's word that it wants a client certificate, which TLS 1.3 and 1.2 say differently. */
const ASKS_FOR_CERTIFICATE = /ALERT_(?:CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE)$/;

export interface TlsRefusal {
  readonly kind: IcebergErrorKind;
  readonly sentence: string;
}

/** What `code` says of a TLS connection, or undefined where it is none of TLS. */
export function tlsRefusal(code: string, hasCertificate: boolean): TlsRefusal | undefined {
  if (!hasCertificate && ASKS_FOR_CERTIFICATE.test(code)) {
    return {
      kind: "authentication",
      sentence: "The server asks for a client certificate.",
    };
  }
  if (PLAIN_CODES.has(code)) {
    return { kind: "connection", sentence: "The server does not speak TLS on this port." };
  }
  if (!isTlsFailureCode(code)) return undefined;
  // A verification result is OpenSSL's own name of it, without an ERR_ prefix; the check of the name has its own code.
  const unverified = code === "ERR_TLS_CERT_ALTNAME_INVALID" || !code.startsWith("ERR_");
  return {
    kind: "connection",
    sentence: unverified
      ? `The server's certificate could not be verified (${code}).`
      : `The TLS handshake failed (${code}).`,
  };
}
