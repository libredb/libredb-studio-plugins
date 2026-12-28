/**
 * The package's failures, each of a contract kind, and the one table that words a gRPC failure as one of them.
 *
 * The table reads the gRPC code and whether the session was being opened, never the text. ChirpStack answers code 16
 * with no text both to a key it refuses and to an object the key may not read, and to a tenant's key it answers the
 * same for an object that does not exist, so the sentence says that rather than guess. A server's or a transport's text
 * is quoted only where it says something the code does not, and only through `shownText`.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";
import { serverText } from "./server-text";
import { shownText } from "./shown-text";

/** The most characters quoted of a status text. */
const QUOTED_CHARACTERS = 500;

/** The contract kinds the package raises. */
type FailureKind = Extract<
  ProviderErrorKind,
  "config" | "connection" | "authentication" | "permission" | "query" | "refused-before-send" | "timeout" | "cancelled"
>;

/** A failure of this package, carrying the contract kind Studio answers it as. */
export class ChirpstackFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
  ) {
    super(message);
    this.name = "ChirpstackFailure";
  }
}

/** What a sentence may name of the connection. */
export interface FailureFacts {
  /** `host:port` as the connection names it: the far end under a tunnel. */
  readonly endpoint: string;
  readonly tls: boolean;
  readonly secretForms: readonly string[];
}

/** A gRPC status as grpc-js raises it. */
interface GrpcStatus extends Error {
  readonly code: number;
  readonly details: string;
}

function isGrpcStatus(error: unknown): error is GrpcStatus {
  if (!(error instanceof Error)) return false;
  const { code, details } = error as Partial<GrpcStatus>;
  return Number.isInteger(code) && typeof details === "string";
}

/** A status text on one line, without the resolver note grpc-js appends, withheld when it holds the API key. */
function quoted(error: GrpcStatus, facts: FailureFacts): string {
  // Looked for in the text as sent, before a break inside the key becomes a space.
  const line = serverText(error.details, facts.secretForms)
    .replace(/\s+/g, " ")
    .trim()
    // Behind the two above, so no pattern reads a run of spaces again from each of them.
    .replace(/ ?Resolution note:$/, "");
  return shownText(line, facts.secretForms, QUOTED_CHARACTERS);
}

function unreachable(error: GrpcStatus, facts: FailureFacts): string {
  const reason = quoted(error, facts).replace(/[\s.]*$/, "");
  const advice = facts.tls
    ? "ChirpStack's own API port has no TLS: an SSL mode needs a TLS proxy in front of it."
    : "If a TLS proxy stands in front of ChirpStack, choose an SSL mode under SSL / TLS.";
  return `Could not reach ChirpStack at ${facts.endpoint} ${facts.tls ? "over" : "without"} TLS: ${reason}. ${advice}`;
}

/**
 * A gRPC failure in the package's words; anything that is no gRPC status, such as the host's own refusal of an address,
 * as the very object.
 */
export function grpcFailure(error: unknown, facts: FailureFacts, during: "open" | "read"): unknown {
  if (error instanceof ChirpstackFailure || !isGrpcStatus(error)) return error;
  switch (error.code) {
    case 1:
      return new ChirpstackFailure("cancelled", "The read was cancelled.");
    case 4:
      return new ChirpstackFailure("timeout", "ChirpStack did not answer in time.");
    case 5:
      return during === "open"
        ? new ChirpstackFailure("config", "ChirpStack has no tenant with this Tenant ID.")
        : new ChirpstackFailure("query", "ChirpStack has no such object.");
    case 8:
      return new ChirpstackFailure(
        "query",
        "ChirpStack's answer is larger than 8 MiB, the most this connection reads at once, or ChirpStack or a proxy in front of it is refusing more requests. Ask for fewer rows, or try again later.",
      );
    case 12:
      return new ChirpstackFailure(
        "connection",
        `The server at ${facts.endpoint} speaks gRPC but not ChirpStack's v4 API.`,
      );
    case 14:
      return new ChirpstackFailure("connection", unreachable(error, facts));
    case 7:
    case 16:
      return during === "open"
        ? new ChirpstackFailure(
            "authentication",
            "ChirpStack refused this API key, or the key does not reach the tenant under Tenant ID. A tenant's key opens only with its own Tenant ID.",
          )
        : new ChirpstackFailure(
            "permission",
            "ChirpStack has no such object, or this API key may not read it: it answers both the same way, and a revoked key too.",
          );
    default: {
      const text = quoted(error, facts);
      return new ChirpstackFailure(
        "query",
        text === ""
          ? `ChirpStack refused the request with gRPC code ${error.code} and no text.`
          : `ChirpStack refused the request: ${text}`,
      );
    }
  }
}

/** A failure as the record throws it: the SDK's error of its kind and words; anything else as itself. */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof ChirpstackFailure)) return error;
  return providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
}
