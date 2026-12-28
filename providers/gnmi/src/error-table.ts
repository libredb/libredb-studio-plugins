/**
 * The package's one error table, in two halves.
 *
 * `toCallFailure` is the client's half: a grpc-js status, a runtime error or the call's own abort becomes a category,
 * decided by the gRPC code and grpc-js's own local texts. `failureOf` is the provider's half: a category becomes a
 * kind and a sentence that says what to do. A sentence carries no grpc-js message and no TLS text, and quotes the
 * target's own text only in the rows that say so, after `serverText` withheld it if it holds the password.
 */
import { TooManyParts } from "./budget";
import { MAX_PARTS_TEXT, MAX_SERVER_TEXT, RECEIVE_CAP_TEXT } from "./constants";
import { isEgressRefusal } from "./egress";
import { type GnmiErrorKind, GnmiFailure } from "./errors";
import { visible } from "./paths";
import { serverText } from "./server-text";
import { MalformedAnswer } from "./values";

export type GnmiRpc = "Capabilities" | "Get" | "Subscribe";

export type TlsProblem = "chain" | "name" | "expired" | "not-tls" | "client-certificate" | "other";

export type FailureCategory =
  | "unauthenticated"
  | "permission-denied"
  | "unimplemented"
  | "invalid-argument"
  | "not-found"
  | "refused"
  | "dns"
  | "tls"
  | "dropped"
  | "unreachable"
  | "unavailable"
  | "deadline"
  | "cancelled"
  | "receive-cap"
  | "target-limit"
  | "malformed"
  | "closed"
  | "other";

/** A classified failure of one call. Its message names the category and nothing a target or grpc-js wrote. */
export class CallFailure extends Error {
  constructor(
    readonly category: FailureCategory,
    readonly rpc: GnmiRpc,
    readonly facts: {
      /** The target's own text, already read through `serverText`; empty when it sent none. */
      readonly said?: string;
      readonly tls?: TlsProblem;
      /** The gRPC status name, where no row of its own says more. */
      readonly status?: string;
      /** What was wrong with a malformed answer. */
      readonly problem?: string;
    } = {},
  ) {
    super(`The gNMI call ${rpc} failed (${category})`);
    this.name = "CallFailure";
  }
}

// -- the client's half -----------------------------------------------------------------------------------------------

/** The gRPC status names by number (grpc/grpc, doc/statuscodes.md). */
const STATUS_NAMES = [
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
] as const;

const BY_STATUS: Readonly<Partial<Record<(typeof STATUS_NAMES)[number], FailureCategory>>> = {
  INVALID_ARGUMENT: "invalid-argument",
  DEADLINE_EXCEEDED: "deadline",
  NOT_FOUND: "not-found",
  PERMISSION_DENIED: "permission-denied",
  RESOURCE_EXHAUSTED: "target-limit",
  UNIMPLEMENTED: "unimplemented",
  UNAUTHENTICATED: "unauthenticated",
};

/** grpc-js 1.14.7's two texts for an answer past the channel's own receive cap, on the wire and inflated. */
const RECEIVE_CAP_TEXTS = ["Received message larger than max", "decompresses to a size larger than"];

/** grpc-js 1.14.7's text for an answer the package's own decoder threw on; what follows it is that error's message. */
const DECODER_FAILED = "Response message parsing error: ";

/** TLS causes inside grpc-js's "No connection established. Last error: ...", in Node's and Bun's texts; first match. */
const TLS_CAUSES: ReadonlyArray<readonly [RegExp, TlsProblem]> = [
  [
    /alert (?:certificate|bad certificate|unknown ca|handshake failure)|ALERT_(?:CERTIFICATE|BAD_CERT|UNKNOWN_CA|HANDSHAKE)/i,
    "client-certificate",
  ],
  [/does not match certificate's altnames|ERR_TLS_CERT_ALTNAME_INVALID/, "name"],
  [/certificate has expired|CERT_HAS_EXPIRED|certificate is not yet valid|CERT_NOT_YET_VALID/, "expired"],
  [
    /unable to verify the first certificate|self[- ]signed certificate|unable to get (?:local )?issuer certificate|UNABLE_TO_|SELF_SIGNED/,
    "chain",
  ],
  [/wrong version number|WRONG_VERSION_NUMBER|packet length too long|PACKET_LENGTH_TOO_LONG/, "not-tls"],
  [/SSL routines|ERR_SSL_|ERR_TLS_/, "other"],
];

function lostConnection(details: string): readonly [FailureCategory, TlsProblem?] | undefined {
  if (details.startsWith("Name resolution failed")) return ["dns"];
  if (details.startsWith("Connection dropped")) return ["dropped"];
  if (details.startsWith("Channel closed before call started")) return ["closed"];
  // Any other text is the target's own UNAVAILABLE.
  if (!details.includes("No connection established")) return undefined;
  const tls = TLS_CAUSES.find(([pattern]) => pattern.test(details));
  if (tls !== undefined) return ["tls", tls[1]];
  if (details.includes("ECONNREFUSED")) return ["refused"];
  if (/ENOTFOUND|EAI_AGAIN/.test(details)) return ["dns"];
  return ["unreachable"];
}

function said(details: string, forms: readonly string[]): string {
  const line = visible(serverText(details, forms).replace(/\s+/g, " ").trim());
  return line.length > MAX_SERVER_TEXT ? `${line.slice(0, MAX_SERVER_TEXT)}...` : line;
}

/**
 * One call's failure, classified. An egress refusal is the host's own answer and is returned as it is; an error that is
 * no status, no malformed answer and no abort is a defect of this package and is returned as it is too.
 */
export function toCallFailure(
  error: unknown,
  rpc: GnmiRpc,
  call: { readonly signal: AbortSignal; readonly deadline: number; readonly now: number },
  forms: readonly string[],
): unknown {
  if (error instanceof CallFailure || isEgressRefusal(error)) return error;
  if (error instanceof TooManyParts) return new CallFailure("receive-cap", rpc);
  if (error instanceof MalformedAnswer) return new CallFailure("malformed", rpc, { problem: error.message });
  // The host aborts a call for either reason; past the deadline the abort is the deadline's.
  if (call.signal.aborted) return new CallFailure(call.now >= call.deadline ? "deadline" : "cancelled", rpc);
  const status = error as { readonly code?: unknown; readonly details?: unknown };
  if (!(error instanceof Error) || typeof status.code !== "number" || typeof status.details !== "string") return error;
  const { code, details } = status as { code: number; details: string };
  const name = STATUS_NAMES[code];
  if (name === "RESOURCE_EXHAUSTED" && RECEIVE_CAP_TEXTS.some((text) => details.includes(text))) {
    return new CallFailure("receive-cap", rpc);
  }
  if (name === "INTERNAL" && details.startsWith(DECODER_FAILED)) {
    return details.endsWith(new TooManyParts().message)
      ? new CallFailure("receive-cap", rpc)
      : new CallFailure("malformed", rpc, { problem: "it is not a message of gNMI" });
  }
  if (name === "UNAVAILABLE") {
    const lost = lostConnection(details);
    if (lost !== undefined) return new CallFailure(lost[0], rpc, lost[1] === undefined ? {} : { tls: lost[1] });
    return new CallFailure("unavailable", rpc, { said: said(details, forms) });
  }
  const category = name === undefined ? undefined : BY_STATUS[name];
  return new CallFailure(category ?? "other", rpc, { said: said(details, forms), status: name ?? `code ${code}` });
}

// -- the provider's half ---------------------------------------------------------------------------------------------

/** What a sentence is written from besides the failure. */
export interface FailureContext {
  readonly endpoint: string;
  /** An open and a health check test the connection itself; a read tests one path. */
  readonly phase: "open" | "read";
  /** The paths asked, as `askedText` names them; absent at the open, which reads the root. */
  readonly asked?: string;
  /** How long the call was given, in milliseconds. */
  readonly waited: number;
}

const TLS_SENTENCES: Readonly<Record<TlsProblem, string>> = {
  chain:
    "its certificate is not signed by an authority this connection trusts. Paste the CA that signed it under SSL / TLS.",
  name: "its certificate is for another name. Connect by a name the certificate holds, or choose the SSL mode verify-ca to check the authority and not the name.",
  expired: "its certificate is not valid today. Renew it on the device, or check the clocks.",
  "not-tls": "it answered without TLS. Check the port, or whether the device serves gNMI without TLS there.",
  "client-certificate":
    "it refused this connection's client certificate, or asked for one that is not set. Fill in the client certificate and key under SSL / TLS.",
  other: "the TLS handshake failed. Check the SSL mode and the certificates under SSL / TLS.",
};

function targetSays(failure: CallFailure): string {
  return failure.facts.said ? ` The target says: ${failure.facts.said}` : "";
}

function durationText(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

function row(failure: CallFailure, context: FailureContext): readonly [GnmiErrorKind, string] {
  const { endpoint, phase } = context;
  const asked = context.asked ?? "the root of the tree";
  switch (failure.category) {
    case "unauthenticated":
      return ["authentication", `${endpoint} refused the user name or the password.`];
    case "permission-denied":
      return phase === "open"
        ? [
            "authentication",
            `${endpoint} refused this account: the credential is wrong, or the account may not read ${asked}.`,
          ]
        : ["query", `This account may not read ${asked}.`];
    case "tls":
      return [
        "connection",
        `No TLS connection to ${endpoint}: ${TLS_SENTENCES[failure.facts.tls ?? "other"]} Nothing was sent.`,
      ];
    case "refused":
      return [
        "connection",
        `${endpoint} refused the connection. Check the port and that gNMI is enabled on the device.`,
      ];
    case "dns":
      return ["connection", `The host name of ${endpoint} could not be resolved.`];
    case "dropped":
      return ["connection", `The connection to ${endpoint} was lost before the answer was complete.`];
    case "unreachable":
      return [
        "connection",
        `No connection to ${endpoint} could be made. Check the host, the port and whether the device expects TLS there.`,
      ];
    case "closed":
      return ["connection", "This connection was closed while the call ran."];
    case "unavailable":
      return ["connection", `${endpoint} answered that it cannot serve gNMI now.${targetSays(failure)}`];
    case "deadline":
      return ["timeout", `${endpoint} did not finish its answer within ${durationText(context.waited)}.`];
    case "cancelled":
      return ["cancelled", "The read was cancelled."];
    case "receive-cap":
      return [
        "query",
        `The answer for ${asked} is larger than this provider reads, ${RECEIVE_CAP_TEXT} or ${MAX_PARTS_TEXT}. Name a deeper path, or add "depth" to a get.`,
      ];
    case "target-limit":
      return ["query", `The target reached a limit of its own reading ${asked}.${targetSays(failure)}`];
    case "unimplemented":
      return [
        "query",
        failure.rpc === "Get"
          ? `The target does not serve this Get for ${asked}. Read it with "once" in place of "get", or leave out "type" and "depth".${targetSays(failure)}`
          : `The target does not serve ${failure.rpc} in the form asked for ${asked}.${targetSays(failure)}`,
      ];
    case "invalid-argument":
      return ["query", `The target refused the path ${asked} as one it does not know or serve.${targetSays(failure)}`];
    case "not-found":
      return ["query", `The target has nothing at ${asked}.${targetSays(failure)}`];
    case "malformed":
      return ["query", `The target's answer for ${asked} could not be read: ${failure.facts.problem}.`];
    case "other":
      return [
        "query",
        `The target failed to answer ${asked} with the gRPC status ${failure.facts.status}.${targetSays(failure)}`,
      ];
  }
}

/** A call's failure as the provider raises it; anything that is not one is returned as it is. */
export function failureOf(error: unknown, context: FailureContext): unknown {
  if (!(error instanceof CallFailure)) return error;
  return new GnmiFailure(...row(error, context));
}
