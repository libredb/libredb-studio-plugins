/**
 * What an answer that is no success becomes. The code names it, not the HTTP status, because one status carries many
 * codes. The server's text is quoted only as `serverText` lets it through, and of a refused signature only its first
 * line, since the lines behind it repeat the signed request.
 */
import { asSentence, AthenaError } from "./errors";
import { type OperationName, PURPOSE, RIGHTS } from "./operations";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

export interface RefusalContext {
  readonly operation: OperationName;
  readonly secretForms: readonly string[];
  /** The error's name in the header `x-amzn-errortype`, for an answer whose body states none. */
  readonly errorType?: string | null;
}

const KEY_UNKNOWN: ReadonlySet<string> = new Set([
  "UnrecognizedClientException",
  "InvalidClientTokenId",
  "MissingAuthenticationToken",
  "MissingAuthenticationTokenException",
  "NotAuthorized",
]);
const SIGNATURE_REFUSED: ReadonlySet<string> = new Set([
  "InvalidSignatureException",
  "IncompleteSignature",
  "IncompleteSignatureException",
  "SignatureDoesNotMatch",
]);
const EXPIRED: ReadonlySet<string> = new Set(["ExpiredTokenException", "ExpiredToken"]);
const NOT_ALLOWED: ReadonlySet<string> = new Set(["AccessDeniedException", "AccessDenied", "OptInRequired"]);
const THROTTLED: ReadonlySet<string> = new Set(["ThrottlingException", "Throttling", "TooManyRequestsException"]);
const SERVER_FAULT: ReadonlySet<string> = new Set([
  "InternalServerException",
  "InternalFailure",
  "ServiceUnavailable",
  "ServiceUnavailableException",
]);
/** The refusals of what a request asks for, whose text says all there is to say. */
const REQUEST_REFUSED: ReadonlySet<string> = new Set([
  "InvalidRequestException",
  "MetadataException",
  "ResourceNotFoundException",
  "ValidationException",
  "ValidationError",
]);

const CONCURRENT = "CONCURRENT_QUERY_LIMIT_EXCEEDED";
const TOO_MANY_RUN =
  "Too many statements run in this account and region now. Try again when one has ended. Nothing was started.";
const TOKEN_EXPIRED = "The temporary credentials have expired. Enter new ones.";
const NOT_ATHENA = "The server's answer is not Athena's. Check Host and Port.";

/** The code a refusal carries when the same request may be sent again after a pause. */
export const THROTTLED_CODE = "Throttled";

/** The failure for an answer this API does not write. The server may have done what it was asked all the same. */
export function notAthena(): AthenaError {
  return new AthenaError("connection", NOT_ATHENA, { unsettled: true });
}

/** A server's text as a sentence may hold it. */
export function quoted(text: string, secretForms: readonly string[]): string {
  return serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** The error's name, with a prefix up to `#` and a suffix from `:` cut, or undefined for no such answer. */
function codeOf(type: unknown): string | undefined {
  return typeof type === "string" ? /^(?:[^#]*#)?([A-Za-z0-9_.]{1,64})(?::|$)/.exec(type)?.[1] : undefined;
}

/** The refusal of an operation this key may not send, with the rights that allow it where the package knows them. */
function denied(operation: OperationName, words: string, code: string): AthenaError {
  const [purpose, rights] = [PURPOSE[operation], RIGHTS[operation]];
  const said = purpose === undefined ? words : `This key may not ${purpose}. Allow ${rights}. ${words}`;
  return new AthenaError("permission", said, { code });
}

/** The failure an answer with a status other than 200 is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, context: RefusalContext): AthenaError {
  const { operation, secretForms, errorType } = context;
  const answer = (typeof body === "object" && body !== null ? body : {}) as Readonly<Record<string, unknown>>;
  const { __type: type, message, Message, Reason } = answer;
  const code = codeOf(type) ?? codeOf(errorType);
  const fault = status >= 500 || (code !== undefined && SERVER_FAULT.has(code));
  if (code === undefined && !fault) return notAthena();
  const name = code === undefined ? `HTTP status ${status}` : quoted(code, secretForms);
  const sent = [Message, message].find((text) => typeof text === "string" && text !== "") as string | undefined;
  const words = sent === undefined ? name : quoted(sent, secretForms);
  if (fault || code === undefined) {
    const facts = { code: name, unsettled: true, passing: true };
    return new AthenaError("connection", `Athena could not answer: ${asSentence(words)}`, facts);
  }
  const refusal = (kind: AthenaError["kind"], sentence: string) => new AthenaError(kind, sentence, { code: name });

  if (KEY_UNKNOWN.has(code)) {
    return refusal(
      "authentication",
      `AWS does not know this access key: ${asSentence(words)} Check Access key ID and that the key is active.`,
    );
  }
  if (SIGNATURE_REFUSED.has(code)) {
    // Read whole before it is cut, so a secret in a later line withholds the first as well.
    const first = words.split(/\r?\n/, 1)[0] as string;
    return refusal(
      "authentication",
      `AWS refused the signature: ${asSentence(first)} Check Secret access key, Region and this machine's clock.`,
    );
  }
  if (EXPIRED.has(code)) return refusal("authentication", TOKEN_EXPIRED);
  if (NOT_ALLOWED.has(code)) return denied(operation, asSentence(words), name);
  if (THROTTLED.has(code)) {
    if (Reason === CONCURRENT) return new AthenaError("query", TOO_MANY_RUN, { code: CONCURRENT });
    return new AthenaError(
      "query",
      `Athena throttled the request, and did so each time it was sent again: ${asSentence(words)} Wait, or do less at once.`,
      { code: THROTTLED_CODE },
    );
  }
  if (code.startsWith("UnknownOperation") || status === 404) return notAthena();
  return refusal("query", REQUEST_REFUSED.has(code) || sent === undefined ? words : `${name}: ${words}`);
}
