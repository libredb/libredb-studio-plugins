/**
 * What ended a TLS connection, read from the runtime's code.
 */
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import { connectionError, type ExasolError, SERVER_WITHOUT_TLS } from "./errors";
import { shownSentence } from "./shown";

/** What a listener without TLS answers a TLS hello with, as Node and Bun name it. */
const PLAIN_LISTENER_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);
const MAX_NAMES = 200;

/** The names a certificate is for, which the runtime hands over with its refusal of the name. */
function namesOf(error: unknown): string {
  const { cert } = error as { cert?: { subjectaltname?: unknown; subject?: { CN?: unknown } } };
  const names = cert?.subjectaltname ?? cert?.subject?.CN;
  return typeof names === "string" && names !== ""
    ? names.replaceAll(/\b(?:DNS|IP Address):/g, "").slice(0, MAX_NAMES)
    : "another name";
}

/**
 * The failure of a TLS connection to `endpoint` that ended with `error`, or that the server closed in the handshake
 * where there is none. A certificate verification result is a TLS failure code without an ERR_ prefix, OpenSSL's own
 * name of it, and the check of the name has a code of its own. An alert is the server refusing the connection. A close
 * with no word is a server that does not speak TLS.
 */
export function tlsFailure(endpoint: string, error: unknown, code: string | undefined): ExasolError {
  if (code === undefined || PLAIN_LISTENER_CODES.has(code)) return connectionError(SERVER_WITHOUT_TLS);
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return connectionError(
      shownSentence(
        `The certificate of ${endpoint} is for ${namesOf(error)}. Use one of them as Host, or write it under TLS server name.`,
      ),
    );
  }
  if (isTlsFailureCode(code) && !code.startsWith("ERR_")) {
    return connectionError(
      `${endpoint} presented a certificate Studio does not trust. Paste the server's certificate, or the one that signed it, under CA Certificate.`,
    );
  }
  return isTlsFailureCode(code)
    ? connectionError(`${endpoint} ended the TLS connection in its greeting. Check Host and Port.`)
    : connectionError(SERVER_WITHOUT_TLS);
}
