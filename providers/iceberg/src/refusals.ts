/**
 * What an answer that is no success becomes. The protocol's error has a message, a type and a stack trace: the type
 * tells the cases apart where it is one of the protocol's, and the status does elsewhere. The stack is never read, and a
 * message is quoted only as `quotedText` lets it through.
 */
import { plainLocation } from "./allowed";
import { memberOf } from "./answer";
import type { SignIn } from "./connection-options";
import { asSentence, type Facts, IcebergError, type IcebergErrorKind, notIceberg } from "./errors";
import { spelled } from "./names";
import { encoded, ICEBERG_REQUESTS, type IcebergRequest } from "./requests";
import { serverText } from "./server-text";
import { shownName, shownSentence } from "./shown";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
const MAX_TYPE = 200;

const SIGN_IN_ASKED = "The catalog asks for a sign-in. Choose one under Sign-in.";
const WRONG_TOKEN = "The catalog refused the token: it is wrong or has expired.";
const GIVEN_TOKEN_REFUSED =
  "The catalog refused the token that the sign-in gave. Check Scope, and whether this catalog takes the tokens of Token URL.";
const WRONG_SIGNATURE =
  "The catalog refused the signature. Check the secret access key, Region and this machine's clock.";
const NO_VIEWS = "This catalog does not list views.";
const ODD_NAME = "This catalog takes no name with such a sign in an address.";
const NOT_KNOWN = "The catalog does not know this request.";
const BUSY = "The catalog takes no request at this moment. Run it again later.";
const OTHER_WORDS =
  " The answer is not in the words of an Iceberg REST catalog, so check Host, Port and Path prefix too.";
const NO_WORD = "The catalog failed without a word.";

/** An address in a text, up to the next blank. The bound keeps a long text without one from being read many times. */
const ADDRESS_IN_TEXT = /[A-Za-z][A-Za-z0-9+.-]{0,30}:\/\S+/g;

/**
 * A text that is not the package's as a sentence quotes it: the one place each of them passes. An address in it may
 * hold a signature or a password, and is held to the rule of a location before the text is cut.
 */
export function quotedText(text: string, secretForms: readonly string[]): string {
  const said = serverText(text.trim(), secretForms).replace(ADDRESS_IN_TEXT, (address) => plainLocation(address));
  return shownSentence(said.slice(0, MAX_QUOTED));
}

/** What the request names, as a sentence says it. */
function notThere(request: IcebergRequest, type: string): string {
  const sentence = (what: string, parts: readonly string[]): string =>
    `The ${what} ${shownName(spelled(parts))} does not exist, or this sign-in may not see it.`;
  if (request.name === "namespaces" && request.parent !== undefined) return sentence("namespace", request.parent);
  if (!("namespace" in request)) return "The catalog does not have what was asked for.";
  if (type === "NoSuchNamespaceException") return sentence("namespace", request.namespace);
  if (request.name === "table") return sentence("table", [...request.namespace, request.table]);
  if (request.name === "view") return sentence("view", [...request.namespace, request.view]);
  return sentence("namespace", request.namespace);
}

/** Whether a name the request asks for stands encoded in its address. */
function hasEncodedSign(request: IcebergRequest): boolean {
  const names = [
    ...("namespace" in request ? request.namespace : []),
    ...(request.name === "namespaces" ? (request.parent ?? []) : []),
    ...(request.name === "table" ? [request.table] : []),
    ...(request.name === "view" ? [request.view] : []),
  ];
  return names.some((name) => encoded(name) !== name);
}

const NOT_THERE: ReadonlySet<string> = new Set([
  "NoSuchTableException",
  "NoSuchViewException",
  "NoSuchNamespaceException",
]);

function unauthorized(signIn: SignIn["kind"]): string {
  switch (signIn) {
    case "none":
      return SIGN_IN_ASKED;
    case "token":
      return WRONG_TOKEN;
    case "oauth":
      return GIVEN_TOKEN_REFUSED;
    case "sigv4":
      return WRONG_SIGNATURE;
  }
}

export interface Refused {
  readonly status: number;
  readonly text: string;
  /** The JSON of the text, or undefined for none. */
  readonly body: unknown;
}

export function refusalOf(
  { status, text, body }: Refused,
  request: IcebergRequest,
  { signIn, secretForms }: { readonly signIn: SignIn["kind"]; readonly secretForms: readonly string[] },
): IcebergError {
  const error = memberOf(body, "error");
  const stated = memberOf(error, "type");
  const said = memberOf(error, "message");
  const type = typeof stated === "string" ? stated.slice(0, MAX_TYPE) : undefined;
  const message = typeof said === "string" && said.trim() !== "" ? said : undefined;
  const facts: Facts = { status, ...(type === undefined ? {} : { type }) };
  const refused = (kind: IcebergErrorKind, sentence: string) => new IcebergError(kind, sentence, facts);
  const words = (): string => (message === undefined ? NO_WORD : asSentence(quotedText(message, secretForms)));

  const doubt = body === undefined && text.trim() !== "" ? OTHER_WORDS : "";

  if (type !== undefined && NOT_THERE.has(type)) return refused("query", notThere(request, type));
  if (status === 401 || status === 419) return refused("authentication", `${unauthorized(signIn)}${doubt}`);
  if (status === 403) {
    if (signIn === "sigv4" && /signature|request time/i.test(message ?? "")) {
      return refused("authentication", WRONG_SIGNATURE);
    }
    return refused("permission", `This sign-in may not ${ICEBERG_REQUESTS[request.name].does}.${doubt}`);
  }
  if (status === 404 && request.name === "views") return refused("query", NO_VIEWS);
  // A server in front of the catalog's own code refuses such an address without a word of the protocol.
  if (status === 400 && message === undefined && hasEncodedSign(request)) return refused("query", ODD_NAME);
  if (status === 405 || status === 406 || status === 501) return refused("connection", NOT_KNOWN);
  if (status === 400 && message?.startsWith("No route for request") === true) return refused("connection", NOT_KNOWN);
  if (status === 429 || status === 503) return refused("database", BUSY);
  if (status >= 500) return refused("database", words());
  if (message !== undefined && status >= 400)
    return refused("query", `The catalog does not take this request: ${words()}`);
  return notIceberg(facts);
}
