/**
 * The failure factory the transport is built with: the SDK builds every refusal and every failure through it, so each
 * is born as this package's class. A failure keeps the SDK's kind and the runtime's code, which the client words
 * (client.ts).
 */
import type { TransportFailureDetail, TransportFailureKind, TransportFailures } from "@libredb/provider-sdk/net";
import { configError } from "./errors";

interface Raised {
  readonly code?: unknown;
  readonly cause?: unknown;
  /** The call to the system that failed. */
  readonly syscall?: unknown;
  /** The failure of each address, where a name has more than one. */
  readonly errors?: unknown;
}

/** What the runtime raised with a code, or what it was raised for. */
function codedIn(raised: unknown, depth = 0): (Raised & { readonly code: string }) | undefined {
  if (typeof raised !== "object" || raised === null || depth > 3) return undefined;
  const { code, cause } = raised as Raised;
  return typeof code === "string" ? (raised as Raised & { readonly code: string }) : codedIn(cause, depth + 1);
}

/** The codes of a lookup, which nothing else has. */
const LOOKUPS: ReadonlySet<unknown> = new Set(["ENOTFOUND", "EAI_AGAIN"]);

/**
 * Whether no request was on its way: a lookup or a connect failed. A connection that stood can fail with the same codes
 * as a connect, so the call that failed decides, which Node.js and Bun both state.
 */
function isOfDial(raised: Raised | undefined): boolean {
  if (raised === undefined) return false;
  const { code, errors, syscall } = raised;
  if (Array.isArray(errors)) return errors.length > 0 && errors.every((each) => isOfDial(codedIn(each)));
  return syscall === "connect" || LOOKUPS.has(code);
}

/** A request that did not complete. The SDK's sentence holds no header, no query and no body. */
export class TransportFailure extends Error {
  constructor(
    readonly failureKind: TransportFailureKind,
    message: string,
    readonly code?: string,
    /** Whether no connection stood that the request could have gone over. */
    readonly ofDial = false,
  ) {
    super(message);
    this.name = "TransportFailure";
  }
}

export const TRANSPORT_FAILURES: TransportFailures = Object.freeze({
  refusal: configError,
  failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) => {
    const raised = codedIn(detail?.cause);
    return new TransportFailure(kind, message, raised?.code, isOfDial(raised));
  },
  unreachable: (endpoint: string) => new TransportFailure("unreachable", `No answer from ${endpoint}`),
});
