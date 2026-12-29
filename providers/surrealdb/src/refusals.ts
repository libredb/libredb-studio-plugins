/**
 * What an error of the server and a failure of its channel become. The channel's come as a gRPC status, whose words are
 * grpc-js's own where no server answered; those are never quoted. A statement's come inside the answer, each with its
 * statement.
 *
 * A text of the server is quoted in one place, `quotedText`, which searches it for the password and the token first.
 */
import { isEgressRefusal } from "./egress";
import { SurrealdbError, type SurrealdbErrorKind } from "./errors";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The longest text of the server a sentence quotes, and the longest one looked through for a secret. */
const MAX_QUOTED = 2_000;
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

const ASKED_TO_SIGN_IN = "The server asks for a user name and a password.";
const SIGN_IN_REFUSED =
  "The server refused the user name, the password or the token. Check that Sign-in names the level the user is defined at.";
const TOKEN_REFUSED = "The server refused the token. It may have expired.";
const NOT_SERVED =
  "This address does not answer SurrealDB's gRPC service. The package needs SurrealDB 3.3 or later, and a proxy in front of it has to pass gRPC.";
const TEXT_TOO_LONG = "The text is longer than the server takes in one request.";
const MESSAGE_TOO_LARGE = "One message of the answer is larger than 32 MiB, the most this package reads.";
const LOST = "The connection was lost.";
const CLOSED = "This connection was closed while the call ran.";
const NEVER_SENT = {
  cancelled: "The statement was cancelled before it was sent.",
  timeout: "The server was not reached within the time. Nothing was sent.",
} as const;
export const ENDED = {
  cancelled: "The statement was cancelled.",
  timeout: "The statement took longer than its time and was ended.",
} as const;

/** TLS causes inside grpc-js's "No connection established. Last error: ...", in Node's and Bun's words; first match. */
const TLS_CAUSES: readonly (readonly [RegExp, string])[] = [
  [
    /alert (?:certificate|bad certificate|unknown ca|handshake failure)|ALERT_(?:CERTIFICATE|BAD_CERT|UNKNOWN_CA|HANDSHAKE)/i,
    "The server refused this connection's client certificate, or asked for one that is not set. Fill in the client certificate and key under SSL / TLS.",
  ],
  [
    /does not match certificate's altnames|ERR_TLS_CERT_ALTNAME_INVALID/,
    "The server's certificate is for another name. Connect by a name the certificate holds.",
  ],
  [
    /certificate has expired|CERT_HAS_EXPIRED|certificate is not yet valid|CERT_NOT_YET_VALID/,
    "The server's certificate is not valid today. Renew it, or check the clocks.",
  ],
  [
    /unable to verify the first certificate|self[- ]signed certificate|unable to get (?:local )?issuer certificate|UNABLE_TO_|SELF_SIGNED/,
    "The server's certificate is not signed by an authority this connection trusts. Paste the CA that signed it under SSL / TLS.",
  ],
  [
    /wrong version number|WRONG_VERSION_NUMBER|packet length too long|PACKET_LENGTH_TOO_LONG/,
    "The server answered without TLS. Check the port and the SSL mode.",
  ],
  [/SSL routines|ERR_SSL_|ERR_TLS_/, "The TLS handshake failed. Check the SSL mode and the certificates."],
];

const NAME_UNKNOWN = "The host name could not be resolved. Check Host.";
const NOT_REACHED =
  "No connection to the server could be made. Check Host, Port and whether the server expects TLS there.";

/** Why no request left, from grpc-js's own words, or undefined where they are the server's. */
function notConnected(details: string): string | undefined {
  if (details.startsWith("Name resolution failed")) return NAME_UNKNOWN;
  if (!details.includes("No connection established")) return undefined;
  const tls = TLS_CAUSES.find(([pattern]) => pattern.test(details));
  if (tls !== undefined) return tls[1];
  if (details.includes("ECONNREFUSED")) return "The server refused the connection. Check Host and Port.";
  return /ENOTFOUND|EAI_AGAIN/.test(details) ? NAME_UNKNOWN : NOT_REACHED;
}

/**
 * What a text of the server's is quoted as, on one line, or the sentence that stands for one with a secret in it. A long
 * one is not cut before it is looked through, since the cut may leave a part of a secret that no form matches.
 */
export function quotedText(text: string, secretForms: readonly string[]): string {
  if (text.length > MAX_READ_KIB * 1_024) return TOO_LONG;
  const line = shownSentence(
    serverText(text, secretForms)
      .replace(/[^\S ]+/g, " ")
      .trim(),
  );
  return line.length > MAX_QUOTED ? `${line.slice(0, MAX_QUOTED)}...` : line;
}

/** A sentence another can follow. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Where a parse error is, from the line of its own the server writes it on. */
const PLACE = /^ --> \[(\d{1,9}):(\d{1,9})\]$/m;

/** The words of a parse error without the lines that repeat the text, and the place they name. */
function placed(message: string): { readonly words: string; readonly at?: { line: number; column: number } } {
  const place = PLACE.exec(message);
  if (place === null) return { words: message };
  return { words: message.slice(0, place.index), at: { line: Number(place[1]), column: Number(place[2]) } };
}

/** An error inside an answer, as the loader reads it. */
export interface WireError {
  readonly kind?: string;
  readonly message?: string;
  readonly details?: { readonly kind?: string };
}

/** The failure a statement's error is thrown as. */
export function statementFailure(error: WireError, secretForms: readonly string[]): SurrealdbError {
  const { words, at } = placed(error.message ?? "");
  const quoted = asSentence(quotedText(words, secretForms) || "The server refused the statement without a word");
  const kind: SurrealdbErrorKind =
    error.kind === "ERROR_KIND_NOT_ALLOWED" ? "permission" : error.details?.kind === "TimedOut" ? "timeout" : "query";
  const follows = /^(?:NotExecuted|Cancelled)$/.test(error.details?.kind ?? "");
  return new SurrealdbError(kind, quoted, { answered: true, follows, at });
}

/** The SDK's word for a call its signal ended before anything of it left. */
export class Unsent extends Error {}

/** Why a call of the package was ended by the package. */
export type EndReason = keyof typeof ENDED;

const INVALID_ARGUMENT = 3;
const DEADLINE_EXCEEDED = 4;
const PERMISSION_DENIED = 7;
const RESOURCE_EXHAUSTED = 8;
const OUT_OF_RANGE = 11;
const UNIMPLEMENTED = 12;
const UNAVAILABLE = 14;
const UNAUTHENTICATED = 16;

/** grpc-js 1.14.7's two texts for a message past the channel's own cap, on the wire and inflated. */
const PAST_CAP = /^Received message larger than max|decompresses to a size larger than/;

/** What a failure is read with beside itself. */
export interface CallFacts {
  /** Why the package ended the call, where it did. */
  readonly ended: EndReason | undefined;
  /** Whether the session was closed. */
  readonly closed: boolean;
  readonly token: boolean;
  readonly secretForms: readonly string[];
}

/**
 * One call's failure. A refusal of Studio's egress service is the host's own answer and is returned as it is; an error
 * that is neither a status nor the package's own is a defect of this package and is returned as it is too.
 */
export function callFailure(error: unknown, { ended, closed, token, secretForms }: CallFacts): unknown {
  if (error instanceof SurrealdbError || isEgressRefusal(error)) return error;
  if (error instanceof Unsent) return new SurrealdbError(ended ?? "cancelled", NEVER_SENT[ended ?? "cancelled"]);
  if (ended !== undefined) return new SurrealdbError(ended, ENDED[ended], { unsettled: true });
  if (closed) return new SurrealdbError("cancelled", CLOSED, { unsettled: true });
  const { code, details } = error as { readonly code?: unknown; readonly details?: unknown };
  if (!(error instanceof Error) || typeof code !== "number" || typeof details !== "string") return error;
  const words = (): string => asSentence(quotedText(details, secretForms) || `The server answered gRPC status ${code}`);
  switch (code) {
    case INVALID_ARGUMENT:
      return statementFailure({ message: details }, secretForms);
    case DEADLINE_EXCEEDED:
      return new SurrealdbError("timeout", ENDED.timeout, { unsettled: true });
    case PERMISSION_DENIED:
      return details.startsWith("Anonymous access")
        ? new SurrealdbError("authentication", ASKED_TO_SIGN_IN)
        : new SurrealdbError("permission", words(), { answered: true });
    case RESOURCE_EXHAUSTED:
      return PAST_CAP.test(details)
        ? new SurrealdbError("query", MESSAGE_TOO_LARGE, { unsettled: true })
        : new SurrealdbError("query", words(), { unsettled: true });
    case OUT_OF_RANGE:
      return details.includes("decoded message length too large")
        ? new SurrealdbError("query", TEXT_TOO_LONG)
        : new SurrealdbError("database", words(), { unsettled: true });
    case UNIMPLEMENTED:
      return new SurrealdbError("connection", NOT_SERVED);
    case UNAVAILABLE: {
      const why = notConnected(details);
      if (why !== undefined) return new SurrealdbError("connection", `${why} Nothing was sent.`);
      if (details.startsWith("Connection dropped")) return new SurrealdbError("connection", LOST, { unsettled: true });
      return new SurrealdbError("connection", `The server is not available: ${words()}`, { unsettled: true });
    }
    case UNAUTHENTICATED:
      return new SurrealdbError("authentication", token ? TOKEN_REFUSED : SIGN_IN_REFUSED);
    default:
      return new SurrealdbError("database", words(), { unsettled: true });
  }
}
