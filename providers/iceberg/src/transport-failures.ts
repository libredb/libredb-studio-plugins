/**
 * The failure factory the transport is built with: the SDK builds every refusal and every failure through it, so each
 * is born as this package's class. A failure keeps the SDK's kind and the runtime's code, which the client words
 * (client.ts).
 */
import type { TransportFailureDetail, TransportFailureKind, TransportFailures } from "@libredb/provider-sdk/net";
import { configError } from "./errors";

/** The code of what the runtime raised, or of what it was raised for. */
function codeOf(raised: unknown, depth = 0): string | undefined {
  if (typeof raised !== "object" || raised === null || depth > 3) return undefined;
  const { code, cause } = raised as { readonly code?: unknown; readonly cause?: unknown };
  return typeof code === "string" ? code : codeOf(cause, depth + 1);
}

/** A request that did not complete. The SDK's sentence holds no header, no query and no body. */
export class TransportFailure extends Error {
  constructor(
    readonly failureKind: TransportFailureKind,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "TransportFailure";
  }
}

export const TRANSPORT_FAILURES: TransportFailures = Object.freeze({
  refusal: configError,
  failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) =>
    new TransportFailure(kind, message, codeOf(detail?.cause)),
  unreachable: (endpoint: string) => new TransportFailure("unreachable", `No answer from ${endpoint}`),
});
