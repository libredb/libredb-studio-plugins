/**
 * What an answer that is no success becomes, and what an archive warns of beside one. Its text is quoted only without
 * what the connection signs in with and without the values of the editor's text: Studio logs the sentence of an error,
 * and those values are names and numbers of patients.
 */
import { memberOf, textOf } from "./answer";
import { asSentence, DicomwebError } from "./errors";
import { DICOMWEB_ROUTES, type DicomwebRequest, type RouteName } from "./routes";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";
import { withoutValues } from "./values-hidden";

/** The longest text of the archive a sentence quotes. */
const MAX_QUOTED = 400;

const SIGN_IN = "The archive refused the sign-in. Check Sign-in, User and Password.";
const ISSUED =
  "The archive refused a token that was just issued. Check Scopes, and that the token address belongs to this archive.";
const BUSY = "The archive takes no more requests for now. Try again later.";
const LONG = "The archive takes no address this long. Name fewer filters or UIDs.";
const NO_SEARCH = "The archive has no such search, or nothing with the UID of this path.";
const NO_WORD = "it gave no reason";

/** What must not stand in a quoted text. */
export interface Withheld {
  readonly secretForms: readonly string[];
  /** The values of the editor's text. */
  readonly hides: readonly string[];
}

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, { secretForms, hides }: Withheld): string {
  const quoted = withoutValues(serverText(text, secretForms), hides);
  return shownSentence(quoted.length > MAX_QUOTED ? `${quoted.slice(0, MAX_QUOTED)}...` : quoted);
}

/** Where a JSON object of a refusal says what was wrong. A bare text is not read, since it may be the whole address. */
const REASONS = ["errorMessage", "Details", "Message", "message"];

function reasonIn(body: unknown): string | undefined {
  const texts = REASONS.map((name) => textOf(body, name));
  return texts.find((text) => text !== undefined && text.trim() !== "")?.trim();
}

/** A warning of an archive: the code for one that is none of the others, its sender, and a text in quotes. */
const WARNING = /^299 \S+ "((?:[^"\\]|\\.)*)"/;

/** The text of a `Warning` header, or undefined for none. */
export function warningIn(header: string | null): string | undefined {
  const [, text] = WARNING.exec(header ?? "") ?? [];
  const said = text?.replaceAll(/\\(.)/g, "$1").trim();
  return said === "" ? undefined : said;
}

/** What the metadata of each route is of. */
const METADATA_OF: Partial<Readonly<Record<RouteName, string>>> = {
  studyMetadata: "study",
  seriesMetadata: "series",
  instanceMetadata: "instance",
};

/** The kind and the sentence of a refusal; `text` is what the archive says of it, as a sentence holds it. */
function worded(status: number, text: string, { route }: DicomwebRequest): readonly [DicomwebError["kind"], string] {
  const of = METADATA_OF[route];
  switch (status) {
    case 401:
      return ["authentication", SIGN_IN];
    case 403:
      return ["permission", `This sign-in may not ${DICOMWEB_ROUTES[route].does}.`];
    case 404:
      return ["query", of === undefined ? NO_SEARCH : `No ${of} with this UID, or this sign-in may not see it.`];
    case 400:
    case 422:
      return ["query", `The archive refused the ${of === undefined ? "search" : "request"}: ${text}`];
    case 413:
    case 414:
      return ["query", LONG];
    case 429:
    case 503:
      return ["query", BUSY];
    default:
      return ["database", `The archive answered ${status}: ${text}`];
  }
}

/** The failure a refusal is thrown as; `body` is the answer's JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, request: DicomwebRequest, withheld: Withheld): DicomwebError {
  const reason = reasonIn(body);
  const text = asSentence(reason === undefined ? NO_WORD : quotedText(reason, withheld));
  const [kind, sentence] = worded(status, text, request);
  return new DicomwebError(kind, sentence, { status });
}

/** The failure for a refused token that was asked for just before. */
export const issuedRefused = (): DicomwebError => new DicomwebError("authentication", ISSUED);

/** The codes of OAuth2 for a refused request (RFC 6749, 5.2), the one part of such an answer that is read. */
const TOKEN_CODES: readonly unknown[] = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
];

/** The failure for an answer of the token address that is no success. */
export function tokenRefusalOf(status: number, body: unknown): DicomwebError {
  if (status !== 400 && status !== 401) {
    return new DicomwebError("connection", `The token address answered ${status}, and no token. Check Token address.`);
  }
  const code = memberOf(body, "error");
  const isKnown = TOKEN_CODES.includes(code);
  // Without a code of OAuth2 the answer may be that of a server which gives no tokens.
  const all = isKnown ? "User and Password" : "Token address, User and Password";
  const check = code === "invalid_scope" ? "Scopes" : all;
  return new DicomwebError(
    "authentication",
    `The token address refused the client: ${isKnown ? String(code) : "no reason was stated"}. Check ${check}.`,
  );
}
