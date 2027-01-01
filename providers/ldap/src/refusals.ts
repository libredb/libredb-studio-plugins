/**
 * A server's result in words. The code decides the sentence, and the server's own text stands behind it. Two things are
 * read from the text, since no code says them: what a domain controller found wrong with a sign-in, and that a server
 * wants one.
 */
import { BOUNDS } from "./bounds";
import type { ConnectionOptions } from "./connection-options";
import { connectionError, LdapError, type LdapErrorFacts, type LdapErrorKind } from "./errors";
import type { Result } from "./messages";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The result codes the package tells apart (RFC 4511, section 4.1.9). */
export const CODES = Object.freeze({
  success: 0,
  operationsError: 1,
  protocolError: 2,
  timeLimitExceeded: 3,
  sizeLimitExceeded: 4,
  authMethodNotSupported: 7,
  strongerAuthRequired: 8,
  partialResults: 9,
  referral: 10,
  adminLimitExceeded: 11,
  unavailableCriticalExtension: 12,
  confidentialityRequired: 13,
  saslBindInProgress: 14,
  noSuchAttribute: 16,
  undefinedAttributeType: 17,
  inappropriateMatching: 18,
  invalidAttributeSyntax: 21,
  noSuchObject: 32,
  invalidDnSyntax: 34,
  inappropriateAuthentication: 48,
  invalidCredentials: 49,
  insufficientAccessRights: 50,
  busy: 51,
  unavailable: 52,
  unwillingToPerform: 53,
});

type Options = Pick<ConnectionOptions, "secretForms" | "signIn">;

/** A server's text or a name in a sentence: on one line, without the password, and not longer than can be read. */
export function quoted(
  raw: string,
  { secretForms }: Pick<Options, "secretForms">,
  most: number = BOUNDS.serverTextCharacters,
): string {
  const text = shownSentence(serverText(raw, secretForms).trim());
  return text.length > most ? `${text.slice(0, most)}...` : text;
}

/** What stands behind a sentence of the package, or nothing where the server gave no text. */
export function serverSays({ text }: Result, options: Pick<Options, "secretForms">): string {
  // Some servers end their text with a NUL.
  const said = text.replace(/\0+$/, "").trim();
  return said === "" ? "" : ` The server says: ${quoted(said, options)}`;
}

/** What a domain controller states behind "data" in the text of a refused sign-in. */
const WRONG = "User or Password is wrong.";
const DOMAIN_REASONS: Readonly<Record<string, string>> = Object.freeze({
  "525": WRONG,
  "52e": WRONG,
  "530": "This account may not sign in at this time.",
  "531": "This account may not sign in from here.",
  "532": "The password of this account has expired.",
  "533": "This account is disabled.",
  "701": "This account has expired.",
  "773": "The password of this account has to be changed first.",
  "775": "This account is locked.",
});

const WANTS_TLS = "The server takes this sign-in only over TLS. Choose an SSL mode under SSL / TLS.";
const WANTS_SIGN_IN = "The server wants a sign-in for this.";
const NO_CERTIFICATE = "The server takes no sign-in by client certificate.";

/** The sentence of a code, whatever was asked for, or undefined. */
function general(result: Result, options: Options): readonly [LdapErrorKind, string] | undefined {
  const { code, text } = result;
  switch (code) {
    case CODES.operationsError:
      return /without authentication|successful bind must be/i.test(text)
        ? ["authentication", WANTS_SIGN_IN]
        : undefined;
    case CODES.inappropriateAuthentication:
      return ["authentication", WANTS_SIGN_IN];
    case CODES.insufficientAccessRights:
      return options.signIn.kind === "anonymous"
        ? ["authentication", WANTS_SIGN_IN]
        : ["query", "This sign-in may not read here."];
    case CODES.strongerAuthRequired:
    case CODES.confidentialityRequired:
      return ["authentication", WANTS_TLS];
    case CODES.busy:
    case CODES.unavailable:
      return ["connection", "The server is busy, or shuts down."];
    default:
      return undefined;
  }
}

function told(
  [kind, sentence]: readonly [LdapErrorKind, string],
  result: Result,
  options: Pick<Options, "secretForms">,
  facts: LdapErrorFacts = {},
): LdapError {
  return new LdapError(kind, `${sentence}${serverSays(result, options)}`, { code: result.code, ...facts });
}

/** The failure of a sign-in. */
export function signInRefusal(result: Result, options: Options): LdapError {
  const { code, text } = result;
  const isCertificate = options.signIn.kind === "certificate";
  const data = /\bdata ([0-9a-f]{3,8})\b/i.exec(text)?.[1]?.toLowerCase() ?? "";
  const reason = Object.hasOwn(DOMAIN_REASONS, data) ? DOMAIN_REASONS[data] : undefined;
  const inWords = (): readonly [LdapErrorKind, string] => {
    if (code === CODES.invalidCredentials) {
      if (reason !== undefined) return ["authentication", reason];
      return [
        "authentication",
        isCertificate ? "The server refused the client certificate." : "The server refused User or Password.",
      ];
    }
    if (code === CODES.authMethodNotSupported || (isCertificate && code === CODES.saslBindInProgress)) {
      return ["authentication", isCertificate ? NO_CERTIFICATE : "The server takes no sign-in with a password."];
    }
    if (code === CODES.invalidDnSyntax) return ["authentication", "User is no DN the server reads."];
    if (code === CODES.unwillingToPerform) return ["authentication", "The server refuses this sign-in."];
    return general(result, options) ?? ["authentication", `The server refused the sign-in with code ${code}.`];
  };
  // Any other reason is one of the account, which the next sign-in may not meet any more.
  const isWrongPassword = code === CODES.invalidCredentials && (reason === undefined || reason === WRONG);
  return told(inWords(), result, options, { isWrongPassword });
}

export function startTlsRefusal(result: Result, options: Options): LdapError {
  return told(["connection", "The server refused StartTLS. Nothing else was sent."], result, options);
}

/** The server's own word that it ends the connection. */
export function disconnected(result: Result, options: Options): LdapError {
  return told(["connection", "The server ended the connection."], result, options);
}

/** The longest part of a DN a sentence repeats. */
const MAX_NAME = 256;

/** The failure of a search below `base`, or of what reads one entry. */
export function searchRefusal(result: Result, base: string, options: Options): LdapError {
  const { code, matched } = result;
  const inWords = (): readonly [LdapErrorKind, string] => {
    switch (code) {
      case CODES.protocolError:
        return ["query", "The server takes the request for a protocol error."];
      case CODES.unavailableCriticalExtension:
        return ["query", "The server does not take a part of this search."];
      case CODES.noSuchAttribute:
      case CODES.undefinedAttributeType:
      case CODES.inappropriateMatching:
      case CODES.invalidAttributeSyntax:
        return ["query", "The filter asks for something the schema does not allow."];
      case CODES.noSuchObject: {
        const name = base === "" ? "of the server's own" : shownSentence(quoted(base, options, MAX_NAME));
        const above = matched === "" ? "" : ` The nearest entry above it is ${quoted(matched, options, MAX_NAME)}.`;
        return ["query", `There is no entry ${name}, or this sign-in may not see it.${above}`];
      }
      case CODES.invalidDnSyntax:
        return ["query", "The server does not read this DN."];
      case CODES.unwillingToPerform:
        return ["query", "The server refuses this search."];
      default:
        return general(result, options) ?? ["query", `The server failed with code ${code}.`];
    }
  };
  return told(inWords(), result, options);
}
