/**
 * What an answer that is no success becomes, and what a statement that failed is thrown as. The server's text is quoted
 * only as `serverText` lets it through, and of a failed statement only what stands before the statement it repeats.
 */
import { SQLSTATE_PATTERN } from "@libredb/provider-sdk/errors";
import { asSentence, DatabricksError, type FailureFacts } from "./errors";
import { type OperationName, RIGHTS } from "./operations";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

export interface RefusalContext {
  readonly operation: OperationName;
  readonly secretForms: readonly string[];
}

/** The code a refusal carries when the same request may be sent again after a pause: it did nothing. */
export const THROTTLED_CODE = "HTTP_429";
/** The code of a service that is not available, which may be asked again for a read alone. */
export const UNAVAILABLE_CODE = "HTTP_503";
/** The code of a refused token, which a new one may replace. */
const TOKEN_REFUSED_CODE = "TOKEN_REFUSED";

const NOT_DATABRICKS = "The server's answer is not Databricks' own. Check Server hostname.";
const TOKEN_REFUSED =
  "Databricks refused the token. It may be wrong, expired or revoked, or belong to another workspace.";
const PRINCIPAL_REFUSED = "Databricks refused the client ID or the secret of the service principal.";
const NO_READ_ONLY_TOKEN =
  "Databricks gave this service principal no token for read-only statements (scope sql:restricted-query). The secret may be limited to other scopes. Nothing was started.";
const BUSY = "Databricks takes no more requests at the moment.";
const MAY_HAVE_STARTED =
  "The statement may have been started. Look at Query History in Databricks before you run it again.";

/** The scope of a token that can run reads alone. */
export const READ_ONLY_SCOPE = "sql:restricted-query";

type Json = Readonly<Record<string, unknown>>;
const objectOf = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;

/** The failure for an answer this API does not write. The server may have done what it was asked all the same. */
export function notDatabricks(): DatabricksError {
  return new DatabricksError("connection", NOT_DATABRICKS, { unsettled: true });
}

/** A server's text as a sentence may hold it. */
export function quoted(text: string, secretForms: readonly string[]): string {
  return serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** Whether `error` is the refusal of the token a request carried. */
export function isTokenRefused(error: unknown): error is DatabricksError {
  return error instanceof DatabricksError && error.facts.code === TOKEN_REFUSED_CODE;
}

/** The failure an answer with a status other than 200 is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, { operation, secretForms }: RefusalContext): DatabricksError {
  const answer = objectOf(body);
  const { error_code: named, message } = answer ?? {};
  const code = typeof named === "string" || typeof named === "number" ? quoted(String(named), secretForms) : undefined;
  const sent = typeof message === "string" && message.trim() !== "" ? quoted(message.trim(), secretForms) : undefined;
  const refusal = (kind: DatabricksError["kind"], sentence: string, facts: FailureFacts = {}) =>
    new DatabricksError(kind, sentence, { status, ...(code === undefined ? {} : { code }), ...facts });

  if (status === 401 || (status === 403 && typeof message === "string" && /invalid access token/i.test(message))) {
    return refusal("authentication", TOKEN_REFUSED, { code: TOKEN_REFUSED_CODE });
  }
  if (status === 429) {
    const said = operation === "start" ? "Nothing was started." : "Wait a little.";
    return refusal("query", `${BUSY} ${said}`, { code: THROTTLED_CODE });
  }
  if (status >= 500) {
    const words = `Databricks could not answer: ${asSentence(sent ?? code ?? `HTTP status ${status}`)}`;
    return refusal("connection", operation === "start" ? `${words} ${MAY_HAVE_STARTED}` : words, {
      unsettled: true,
      passing: true,
      ...(status === 503 ? { code: UNAVAILABLE_CODE } : {}),
    });
  }
  const words = sent ?? code;
  if (answer === undefined || words === undefined) return notDatabricks();
  if (status === 403) {
    const { purpose, allow } = RIGHTS[operation];
    return refusal("permission", `This token may not ${purpose}. It takes ${allow}. ${asSentence(words)}`);
  }
  if (status === 404 && (operation === "status" || operation === "chunk" || operation === "cancel")) {
    return refusal("query", "Databricks no longer holds this statement.");
  }
  return refusal("query", words);
}

/** The failure for the token endpoint's answer to a request of a token of `scope`. */
export function tokenRefusalOf(
  status: number,
  body: unknown,
  scope: string,
  secretForms: readonly string[],
): DatabricksError {
  const { error } = objectOf(body) ?? {};
  if (status === 429)
    return new DatabricksError("query", `${BUSY} Wait a little.`, { code: THROTTLED_CODE, passing: true });
  if (status >= 500) {
    const facts = { passing: true, ...(status === 503 ? { code: UNAVAILABLE_CODE } : {}) };
    return new DatabricksError("connection", `Databricks could not give a token: HTTP status ${status}.`, facts);
  }
  if (typeof error === "string" && /scope/i.test(error)) {
    if (scope === READ_ONLY_SCOPE) return new DatabricksError("permission", NO_READ_ONLY_TOKEN);
    const words = `Databricks gave this service principal no token of the scopes ${scope}. The secret may be limited to other scopes.`;
    return new DatabricksError("permission", words);
  }
  if (status === 401 || (status === 400 && objectOf(body) !== undefined)) {
    return new DatabricksError("authentication", PRINCIPAL_REFUSED);
  }
  const { message } = objectOf(body) ?? {};
  if (status === 403 && typeof message === "string") {
    return new DatabricksError("permission", `Databricks gave no token: ${asSentence(quoted(message, secretForms))}`);
  }
  return notDatabricks();
}

/** What a failed statement's status says. */
export interface StatementFailure {
  readonly errorCode: string | undefined;
  readonly message: string | undefined;
  readonly sqlState: string | undefined;
}

interface FailureContext {
  /** The text that was sent. */
  readonly statement: string;
  readonly secretForms: readonly string[];
  /** Whether the statement was started with a token for reads alone that the package asked for. */
  readonly readOnlyPrincipal: boolean;
}

/** Where `words` place a fault in `statement`: a line from 1 and a character in it from 0. */
function positionIn(statement: string, words: string): number | undefined {
  const [, line, character] = /\(line (\d{1,7}), pos (\d{1,7})\)/.exec(words) ?? [];
  if (line === undefined || Number(line) === 0) return undefined;
  let start = 0;
  for (let left = Number(line) - 1; left > 0; left -= 1) {
    start = statement.indexOf("\n", start) + 1;
    if (start === 0) return undefined;
  }
  const position = start + Number(character) + 1;
  return position <= statement.length ? position : undefined;
}

/** How the limit of an answer is recognized by its words, which no document states. */
const RESULT_LIMIT = /\b25 ?MiB\b|\binline\b[^\n]*\b(?:limit|size|large|larger|exceeds?|exceeded)\b/i;
const TOO_LARGE =
  "The result is larger than 25 MiB, the most Databricks hands out in this way. The statement ran and is billed. Select fewer rows or columns.";
const READS_ALONE = "Databricks refused it: the token is for reads alone.";
const OTHERS_FUNCTIONS =
  "On a read-only connection of a service principal Databricks also refuses functions somebody defined.";

/** What a statement that failed is thrown as. */
export function failedStatement(failure: StatementFailure, context: FailureContext): DatabricksError {
  const { statement, secretForms, readOnlyPrincipal } = context;
  const { errorCode, message = "" } = failure;
  // The statement is repeated behind this line, up to its whole length.
  const repeated = message.search(/^== SQL/m);
  const words = quoted((repeated === -1 ? message : message.slice(0, repeated)).trim(), secretForms);
  if (words === "") {
    return new DatabricksError("query", "The statement failed, and Databricks stated no reason.");
  }
  const code = /^\[([A-Z][A-Z0-9_.]{0,63})\]/.exec(words)?.[1];
  const stated = failure.sqlState ?? /\bSQLSTATE: ([0-9A-Z]{5})\b/.exec(words)?.[1];
  const sqlState = stated !== undefined && SQLSTATE_PATTERN.test(stated) ? stated : undefined;
  const facts: FailureFacts = {
    ...(code === undefined ? {} : { code }),
    ...(sqlState === undefined ? {} : { sqlState }),
  };
  if (sqlState === "42KD1" || code === "OP_NOT_SUPPORTED_READ_ONLY") {
    return new DatabricksError("permission", `${READS_ALONE} ${words}`, facts);
  }
  if (sqlState === "42501" || code?.startsWith("INSUFFICIENT_PERMISSIONS") === true) {
    const said = readOnlyPrincipal ? `${asSentence(words)} ${OTHERS_FUNCTIONS}` : words;
    return new DatabricksError("permission", said, facts);
  }
  if (errorCode === "DEADLINE_EXCEEDED") return new DatabricksError("timeout", words, facts);
  // `inline` alone is a function of the language, so a statement that is wrong about it is not one of these.
  const isOfTheText = sqlState?.startsWith("42") === true;
  if (errorCode === "RESOURCE_EXHAUSTED" || (!isOfTheText && RESULT_LIMIT.test(words))) {
    return new DatabricksError("query", `${asSentence(words)} ${TOO_LARGE}`, facts);
  }
  const position = positionIn(statement, words);
  return new DatabricksError("query", words, { ...facts, ...(position === undefined ? {} : { position }) });
}
