/**
 * What an answer that is no success becomes. The service names what is wrong with a code, in a header or in the body;
 * what is known is worded here, and any other word of the service is quoted only as `serverText` lets it through.
 *
 * No message of a refused sign-in is quoted at all: the service repeats in it the text that was signed and the
 * signature it was sent.
 */
import type { Service } from "./account-host";
import { isObject } from "./answer";
import type { SignIn } from "./connection-options";
import { AzureError, type AzureErrorKind, notAzure } from "./errors";
import { AZURE_REQUESTS, type AzureRequest, resourceOf } from "./requests";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";
import { isoSeconds } from "./times";
import { readErrorDocument } from "./xml";

/** The longest text of the server a sentence quotes, and the largest body that is searched for one. */
const QUOTED_MAX = 2_000;
const ERROR_BODY_MAX = 65_536;
/** The most of a name a sentence repeats. */
const NAME_MAX = 200;

export interface RefusalContext {
  readonly request: AzureRequest;
  readonly signIn: SignIn;
  readonly account: string;
  readonly emulator: boolean;
  /** Whether the connection is being opened, so that what is wrong is most likely its fields. */
  readonly opening: boolean;
  readonly secretForms: readonly string[];
}

export interface Refused {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: Buffer;
}

const PLURAL: Readonly<Record<Service, string>> = { blob: "blobs", table: "tables", queue: "queues" };
const SIGN_IN: Readonly<Record<SignIn["method"], string>> = {
  key: "account key",
  sas: "SAS",
  application: "token",
  token: "token",
};

const FILTER_HELP =
  "A text stands in single quotes, a whole number of 64 bits ends in L, a time is datetime'2027-01-01T00:00:00Z' and an id guid'...'. There is no wildcard.";
const FORM_REFUSED = "The server did not take the form of this request.";
const FAILED = "The server failed without a word.";
const BUSY = "The account is busy and turned the request away. Run it again in a moment.";
const STOPPED = "The server stopped this request after its time. Narrow it.";
const CHANGED = "The blob changed while it was read.";
const NOTHING_HERE = "The server has nothing under this name.";
const CUSTOM_DOMAIN =
  "The blob service of Azure answered, and not for this account. Enter the account's own address as Host, such as myaccount.blob.core.windows.net.";

/** What the service says is wrong, and its own word for it. */
function wordsOf({ headers, body }: Refused): { readonly code: string | undefined; readonly message: string } {
  const named = headers.get("x-ms-error-code");
  const code = named !== undefined && /^[A-Za-z0-9]{1,100}$/.test(named) ? named : undefined;
  if (body.length === 0 || body.length > ERROR_BODY_MAX) return { code, message: "" };
  const document = readErrorDocument(body);
  if (document !== undefined) return { code: code ?? document.code, message: document.message };
  let read: unknown;
  try {
    read = JSON.parse(body.toString("utf8"));
  } catch {
    return { code, message: "" };
  }
  const error = isObject(read) ? read["odata.error"] : undefined;
  if (!isObject(error)) return { code, message: "" };
  const { code: own, message } = error;
  const value = isObject(message) ? message.value : undefined;
  return {
    code: code ?? (typeof own === "string" ? own : undefined),
    message: typeof value === "string" ? value : "",
  };
}

/** The first line of the service's message as a sentence may quote it: the lines after it name the request. */
function quotable(message: string, forms: readonly string[]): string {
  const [line = ""] = serverText(message, forms).split(/\r?\n/);
  const shown = shownSentence(line.trim());
  return shown.length > QUOTED_MAX ? `${shown.slice(0, QUOTED_MAX).toWellFormed()}...` : shown;
}

/** When a SAS is over or has not begun, by this machine's clock. */
function timeOfSas(signIn: SignIn): string {
  if (signIn.method !== "sas") return "";
  const { starts, ends } = signIn.sas;
  if (ends !== undefined && ends < Date.now()) return ` It ended at ${isoSeconds(ends)}.`;
  if (starts !== undefined && starts > Date.now()) return ` It begins at ${isoSeconds(starts)}.`;
  return "";
}

/** The sentence for a sign-in the service does not take. */
function unauthenticated({ signIn, account }: RefusalContext): string {
  switch (signIn.method) {
    case "key":
      return `The server refused the account key. Check that it is a key of the account ${account}, and that this machine's clock is right: a request more than 15 minutes off is refused.`;
    case "sas":
      return `The server refused the SAS. It may have been changed, be over, or be signed with a key that was renewed.${timeOfSas(signIn)}`;
    case "application":
      return "The server refused the application's token. Check that Tenant ID is the directory the account belongs to.";
    case "token":
      return "The server refused the access token. It works for about an hour and must be one for https://storage.azure.com/.";
  }
}

/** The way in for a sign-in that reaches one resource, whose first request is a list of the account. */
const orOneOf = ({ request, signIn, opening }: RefusalContext): string =>
  opening && signIn.method !== "key" && resourceOf(request) === undefined
    ? " Where it reaches one container, table or queue, name that under Only this resource."
    : "";

/** The sentence for what a sign-in lacks a right for, with what would give it that right. */
function forbidden(context: RefusalContext): string {
  const { request, signIn } = context;
  const { does, permission, role } = AZURE_REQUESTS[request.row];
  const needs = {
    key: "",
    sas: ` The SAS needs ${permission}.`,
    application: ` The application needs ${role}.`,
    token: ` The person or application behind the token needs ${role}.`,
  }[signIn.method];
  return `This sign-in may not ${does}.${needs}${orOneOf(context)}`;
}

/** A name as a sentence repeats it. */
function shownName(name: string): string {
  return shownSentence(name.length > NAME_MAX ? `${name.slice(0, NAME_MAX).toWellFormed()}...` : name);
}

function missing(code: string | undefined, { request, account, emulator }: RefusalContext): [AzureErrorKind, string] {
  const resource = resourceOf(request);
  if (resource === undefined) {
    return emulator && code === "ResourceNotFound"
      ? ["connection", `The server does not know the account ${account}. Check Account name.`]
      : ["query", NOTHING_HERE];
  }
  if (code === "BlobNotFound" && "blob" in request) {
    return ["query", `The blob ${shownName(request.blob)} does not exist.`];
  }
  const ofResource = { container: "ContainerNotFound", table: "TableNotFound", queue: "QueueNotFound" }[resource.kind];
  return ["query", code === ofResource ? `The ${resource.kind} ${resource.name} does not exist.` : NOTHING_HERE];
}

/** What each code of a refusal means to the one who signed in. */
function turnedAway(code: string | undefined, context: RefusalContext): [AzureErrorKind, string] {
  const { request, signIn, opening } = context;
  const { service } = AZURE_REQUESTS[request.row];
  switch (code) {
    case "AuthenticationFailed":
      return ["authentication", unauthenticated(context)];
    // A network rule in Azure, and a wrong key at the emulator.
    case "AuthorizationFailure":
      return [
        opening ? "authentication" : "permission",
        `The server did not let this request in. Either the account's network rules keep this machine's address out, or the ${SIGN_IN[signIn.method]} is wrong.${timeOfSas(signIn)}`,
      ];
    case "AuthorizationServiceMismatch":
      return ["permission", `This SAS is not for ${PLURAL[service]}.`];
    case "AuthorizationResourceTypeMismatch":
      return [
        "permission",
        `This SAS may not ${AZURE_REQUESTS[request.row].does}: its resource types (srt) leave that out.${orOneOf(context)}`,
      ];
    case "AuthorizationProtocolMismatch":
      return ["permission", "This SAS is for HTTPS alone. Choose an SSL mode under SSL / TLS."];
    case "AuthorizationSourceIPMismatch":
      return ["permission", "This SAS is not for this machine's address."];
    case "KeyBasedAuthenticationNotPermitted":
      return [
        "permission",
        "This account takes no account key and no SAS made with one. Sign in with an Entra application or an access token.",
      ];
    case "AccountIsDisabled":
    case "InsufficientAccountPermissions":
      return ["permission", "The account is disabled, or reads are turned off for it."];
    default:
      return ["permission", forbidden(context)];
  }
}

function conflict(code: string | undefined, { request }: RefusalContext, said: string): [AzureErrorKind, string] {
  const resource = resourceOf(request);
  switch (code) {
    case "BlobArchived":
      return ["query", BLOB_ARCHIVED];
    case "BlobBeingRehydrated":
      return ["query", BLOB_ON_ITS_WAY];
    case "BlobUsesCustomerSpecifiedEncryption":
      return ["query", "This blob is encrypted with a key of its own, which the connection does not have."];
    case "ContainerBeingDeleted":
    case "QueueBeingDeleted":
    case "TableBeingDeleted":
      if (resource !== undefined) return ["query", `The ${resource.kind} ${resource.name} is being deleted.`];
      break;
    default:
  }
  return ["query", said || FORM_REFUSED];
}

export const BLOB_ARCHIVED =
  "This blob is archived. It can be read after it was moved to another tier, which takes hours.";
export const BLOB_ON_ITS_WAY = "This blob is on its way out of the archive and cannot be read yet.";

function worded(refused: Refused, code: string | undefined, said: string, context: RefusalContext) {
  const { status } = refused;
  const { request } = context;
  const answer = (kind: AzureErrorKind, sentence: string): [AzureErrorKind, string] => [kind, sentence];
  if (status === 401) return answer("authentication", unauthenticated(context));
  if (status === 403) return turnedAway(code, context);
  if (status === 404) return missing(code, context);
  if (status === 409) return conflict(code, context, said);
  if (status === 412) return answer("query", CHANGED);
  if (status === 429 || code === "ServerBusy") return answer("database", BUSY);
  if (status === 504 || code === "OperationTimedOut") return answer("timeout", STOPPED);
  if (status >= 500) return answer("database", said || FAILED);
  if (request.row === "entities" && request.filter !== undefined) {
    return answer("query", `${said || FORM_REFUSED} ${FILTER_HELP}`);
  }
  return answer("query", said || FORM_REFUSED);
}

/** The failure an answer with a status of a refusal is thrown as. */
export function refusalOf(refused: Refused, context: RefusalContext): AzureError {
  const { status, headers } = refused;
  const { code, message } = wordsOf(refused);
  // Another server at the address is met by the first request, and its own words would say nothing of that.
  if (context.opening && context.emulator && (headers.get("server") ?? "").startsWith("Windows-Azure-")) {
    return new AzureError("connection", CUSTOM_DOMAIN, status, code);
  }
  if (context.opening && code === undefined && status < 500)
    return notAzure(AZURE_REQUESTS[context.request.row].service);
  const [kind, sentence] = worded(refused, code, quotable(message, context.secretForms), context);
  return new AzureError(kind, sentence, status, code);
}
