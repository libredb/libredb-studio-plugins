/**
 * The failure factory the transports are built with: the SDK builds every refusal and every failure through it, so
 * each is born as this package's class. A failure keeps the SDK's kind, which the client words (client.ts).
 */
import type { TransportFailureDetail, TransportFailureKind, TransportFailures } from "@libredb/provider-sdk/net";
import { configError } from "./errors";

/** The runtime's codes of a connection that was never made, so nothing was sent over it. */
const NEVER_CONNECTED: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * The runtime's codes of a certificate that did not pass, which is read before a request is written. OpenSSL's own
 * reasons (ERR_SSL_) are left out: they come behind a request as well.
 */
const CERTIFICATE_REFUSED = /^(?!ERR_SSL_)(?:.*CERT|UNABLE_TO_)/;

function neverReached(code: unknown): boolean {
  return NEVER_CONNECTED.has(code) || (typeof code === "string" && CERTIFICATE_REFUSED.test(code));
}

function codeOf(cause: unknown): unknown {
  return typeof cause === "object" && cause !== null ? (cause as { readonly code?: unknown }).code : undefined;
}

/** A request that did not complete. The SDK's sentence holds no header, no query and no body. */
export class TransportFailure extends Error {
  constructor(
    readonly failureKind: TransportFailureKind,
    message: string,
    /** Whether the request is known never to have reached the server. */
    readonly neverSent = false,
  ) {
    super(message);
    this.name = "TransportFailure";
  }
}

export const TRANSPORT_FAILURES: TransportFailures = Object.freeze({
  refusal: configError,
  failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) =>
    new TransportFailure(kind, message, neverReached(codeOf(detail?.cause))),
  unreachable: (endpoint: string) => new TransportFailure("unreachable", `No answer from ${endpoint}`, true),
});
