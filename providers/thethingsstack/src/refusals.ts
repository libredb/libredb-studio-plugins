/**
 * What an answer other than a success becomes: read from its HTTP status and from the name The Things Stack gives its
 * errors, `<namespace>:<name>`, never from the text of a message.
 *
 * The server's own sentence is not shown. Of its answer a user sees the error's name, the rights it says are missing
 * and the correlation id an operator finds the request by, each held to its form and searched for the API key first.
 */
import { rightNames } from "./auth-info";
import { type ConnectionOptions, DOCUMENTED_KEY_FORM } from "./connection-options";
import { AbsentRecordError, NotFoundError, ThethingsstackError } from "./errors";
import type { RouteId, RouteIds } from "./routes";
import { serverText } from "./server-text";

/** What the refusal of an answer needs beside the answer. */
export interface RefusalContext {
  readonly route: RouteId;
  readonly ids: RouteIds;
  readonly options: Pick<ConnectionOptions, "secretForms" | "keyHasDocumentedForm">;
  /** The seconds the server says to wait, as its header gave them. */
  readonly retryAfter: string | null;
}

interface ServerError {
  /** `<namespace>:<name>`. */
  readonly name: string;
  readonly correlationId: string | undefined;
  readonly missingRights: readonly string[];
}

const ERROR_NAME = /^[a-z0-9_/]{1,100}:[a-z0-9_]{1,60}$/;
const CORRELATION_ID = /^[0-9a-f]{32}$/;
const SECONDS = /^[1-9]\d{0,5}$/;

/** The most rights one sentence names. */
const MAX_NAMED_RIGHTS = 20;

/** An error that says a record is absent from the one server a route asks, by route. */
const ABSENT: Partial<Record<RouteId, string>> = {
  networkDevice: "pkg/redis:not_found",
  applicationDevice: "pkg/redis:not_found",
  gatewayConnection: "pkg/gatewayserver:not_connected",
};

const NOT_THE_THINGS_STACK =
  "The address answered, but not as The Things Stack does. Check Host, Port, Path prefix and the SSL mode.";

/** The refusal of an answer that is no answer of the API. */
export function notTheThingsStack(): ThethingsstackError {
  return new ThethingsstackError("connection", NOT_THE_THINGS_STACK);
}

/** The error an answer's body names, or undefined where it names none in the server's form. */
function serverErrorOf(body: unknown): ServerError | undefined {
  const details = (body as { details?: unknown } | null)?.details;
  const first = Array.isArray(details) ? (details[0] as Record<string, unknown> | null) : undefined;
  const name = `${String(first?.namespace)}:${String(first?.name)}`;
  if (!first || !ERROR_NAME.test(name)) return undefined;
  const correlationId = first.correlation_id;
  return {
    name,
    correlationId: typeof correlationId === "string" && CORRELATION_ID.test(correlationId) ? correlationId : undefined,
    missingRights: rightNames((first.attributes as { missing?: unknown } | null | undefined)?.missing),
  };
}

/** A list of right names for a sentence, its rest counted. */
export function namedRights(rights: readonly string[]): string {
  const rest = rights.length - MAX_NAMED_RIGHTS;
  return `${rights.slice(0, MAX_NAMED_RIGHTS).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** What a route asked for, in words. */
function asked(route: RouteId, { application, device, gateway }: RouteIds): string {
  if (route === "gateway" || route === "gatewayConnection") return `gateway ${gateway}`;
  if (route === "application" || route === "devices") return `application ${application}`;
  if (route === "device" || route === "networkDevice" || route === "applicationDevice") {
    return `end device ${device} of application ${application}`;
  }
  return "the requested list";
}

function absentSentence(route: RouteId): string {
  if (route === "networkDevice") return "The device is not registered in the Network Server.";
  if (route === "applicationDevice") return "The device is not registered in the Application Server.";
  return "The gateway is not connected to this Gateway Server.";
}

/** The failure an unsuccessful answer becomes. `body` is the parsed answer, or undefined for one that is no JSON. */
export function refusalOf(status: number, body: unknown, context: RefusalContext): ThethingsstackError {
  const { route, ids, options, retryAfter } = context;
  const quoted = (text: string) => serverText(text, options.secretForms);
  const error = serverErrorOf(body);
  const reference =
    error === undefined
      ? ""
      : ` (${quoted(error.name)}${error.correlationId === undefined ? "" : `, correlation id ${quoted(error.correlationId)}`})`;

  if (status === 401 || error?.name === "pkg/auth:token") {
    const form = options.keyHasDocumentedForm ? "" : ` ${DOCUMENTED_KEY_FORM}`;
    return new ThethingsstackError(
      "authentication",
      `The Things Stack did not accept this API key${reference}. It may be mistyped, deleted or expired.${form}`,
    );
  }
  // The Things Stack names every refusal of a right, so a 403 without a name is a proxy's or another server's.
  if (status === 403 && error !== undefined) {
    const missing = error.missingRights.filter((right) => quoted(right) === right);
    const lacks = missing.length === 0 ? "" : ` It lacks ${namedRights(missing)}.`;
    return new ThethingsstackError("permission", `This API key may not read this.${lacks}${reference}`);
  }
  if (status === 429) {
    const seconds = retryAfter !== null && SECONDS.test(retryAfter) ? Number(retryAfter) : undefined;
    const when = seconds === undefined ? "later" : `in ${seconds} second${seconds === 1 ? "" : "s"}`;
    return new ThethingsstackError(
      "query",
      `The server limits how often it may be read and refused this request. Try again ${when}.`,
    );
  }
  if (status >= 500) {
    return new ThethingsstackError("query", `The server failed with HTTP ${status}${reference}.`);
  }
  if (error === undefined) return notTheThingsStack();
  if (status === 404) {
    if (ABSENT[route] === error.name) return new AbsentRecordError(absentSentence(route));
    return new NotFoundError(`Not found: ${quoted(asked(route, ids))}.${reference}`);
  }
  return new ThethingsstackError("query", `The server refused the request${reference}.`);
}
