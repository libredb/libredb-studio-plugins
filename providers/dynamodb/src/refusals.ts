/**
 * What an answer that is no success becomes. The code names it, not the HTTP status, because one status carries many
 * codes. The server's text is quoted where it helps and only as `serverText` lets it through; a refusal of the key
 * never quotes it, since the server repeats the signed request there, and a refusal of a page the package asked for
 * itself never does either, since it may repeat the key the page starts from.
 */
import { asSentence, DynamodbError, unsettled } from "./errors";
import type { OperationName } from "./operations";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

export interface RefusalContext {
  readonly operation: OperationName;
  /** Whether the refused request carries a continuation the package added. */
  readonly continues: boolean;
  readonly writes: boolean;
  readonly secretForms: readonly string[];
}

const KEY_REFUSED: ReadonlySet<string> = new Set([
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "IncompleteSignature",
  "IncompleteSignatureException",
  "MissingAuthenticationToken",
  "MissingAuthenticationTokenException",
  "InvalidClientTokenId",
]);
/** The refusals of what a request asks for, whose text says all there is to say. */
const STATEMENT_REFUSED: ReadonlySet<string> = new Set([
  "ResourceNotFoundException",
  "ValidationException",
  "ValidationError",
  "SerializationException",
  "ConditionalCheckFailedException",
  "DuplicateItem",
  "DuplicateItemException",
  "ItemCollectionSizeLimitExceededException",
  "ReplicatedWriteConflictException",
  "TransactionConflictException",
]);
const THROTTLED: ReadonlySet<string> = new Set([
  "ProvisionedThroughputExceededException",
  "ThrottlingException",
  "RequestLimitExceeded",
]);
const SERVER_FAULT: ReadonlySet<string> = new Set(["InternalServerError", "InternalFailure", "ServiceUnavailable"]);

const KEY_REFUSED_SAID =
  "The server refused the access key. Check the access key ID, the secret access key, the session token of temporary credentials, and that the clock of Studio's server is right.";
const TOKEN_EXPIRED = "The session token has expired. Enter new temporary credentials.";
const NO_PARTIQL =
  'This server does not run PartiQL. Write a JSON request, such as {"Scan": {"TableName": "Orders", "Limit": 50}}.';
const NOT_DYNAMODB = "The answer is not one of the DynamoDB API. Check Host and Port.";

/** The failure for an answer this API does not write. */
export function notDynamodb(writes: boolean): DynamodbError {
  return unsettled("connection", NOT_DYNAMODB, writes);
}

/** The error's name, `com.amazonaws.dynamodb.v20120810#Name` or the name alone, or undefined for no such answer. */
function codeOf(type: unknown): string | undefined {
  return typeof type === "string" ? /^(?:[^#]*#)?([A-Za-z0-9_.:]{1,64})$/.exec(type)?.[1] : undefined;
}

/** The failure an answer with a status other than 200 is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, context: RefusalContext): DynamodbError {
  const { operation, continues, writes, secretForms } = context;
  const { __type: type, message, Message } = (body ?? {}) as Readonly<Record<string, unknown>>;
  const code = codeOf(type);
  if (code === undefined) return notDynamodb(writes);
  const quoted = (text: string): string => serverText(text, secretForms).slice(0, MAX_QUOTED);
  const name = quoted(code);
  const sent = [message, Message].find((text) => typeof text === "string" && text !== "") as string | undefined;
  const text = continues || sent === undefined ? name : quoted(sent);
  const refusal = (kind: DynamodbError["kind"], sentence: string) => new DynamodbError(kind, sentence, code);

  if (KEY_REFUSED.has(code)) return refusal("authentication", KEY_REFUSED_SAID);
  if (code === "ExpiredTokenException") return refusal("authentication", TOKEN_EXPIRED);
  if (code === "AccessDeniedException") {
    return refusal("permission", `The server refused ${operation} for this key: ${text}`);
  }
  if (code === "UnknownOperationException") {
    return refusal("query", operation === "ExecuteStatement" ? NO_PARTIQL : `This server does not know ${operation}.`);
  }
  if (THROTTLED.has(code)) {
    return refusal(
      "database",
      `DynamoDB throttled the request: ${asSentence(text)} Nothing was sent again. Wait, or read less at once.`,
    );
  }
  if (status >= 500 || SERVER_FAULT.has(code)) return unsettled("database", text, writes, code);
  if (continues) {
    return refusal("query", `The server refused to go on from the page before (${name}). Run the statement again.`);
  }
  return refusal("query", STATEMENT_REFUSED.has(code) || sent === undefined ? text : `${name}: ${text}`);
}
