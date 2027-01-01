/**
 * What an answer that is no success becomes. There are two: one with another HTTP status than 200, which the web server
 * in front of the bridge gives, and a request the bridge refused inside an answer of 200. What is known is worded here.
 * Any other word of the broker is quoted in one line, only as `serverText` lets it through; a page is never quoted.
 *
 * The bridge writes what went wrong first and what was asked behind it, so a reading begins at the start of the text:
 * a filter or a name that holds such words itself changes nothing.
 */
import type { JsonObject } from "./answer";
import { ActivemqError } from "./errors";
import type { Product } from "./product";
import type { BridgeRequest } from "./requests";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The longest text of the broker a sentence quotes. */
const MAX_QUOTED = 2_000;

export interface RefusalContext {
  readonly product: Product;
  /** The path the bridge is asked at, and the origin that is sent. */
  readonly bridgePath: string;
  readonly sentOrigin: string;
  readonly secretForms: readonly string[];
  /** Whether the answer is the first of a connection, which meets a wrong path or port. */
  readonly opening: boolean;
}

export interface Refused {
  readonly status: number;
  readonly text: string;
  readonly retryAfter: string | null;
}

const WRONG_PASSWORD = "The broker refused the user or the password.";
const TOO_OFTEN =
  "The broker's web server takes at most a number of requests in a second from one address, 100 unless configured otherwise. Try again.";
const INVALID_FILTER =
  "The broker cannot read this filter. Texts stand in single quotes, and a name is a header or a property, such as region = 'eu'.";
const NOT_A_NUMBER = "The broker did not write a number that one of these messages holds.";

const lockedFor = (seconds: string): string =>
  `The broker takes no sign-in from Studio's address for ${seconds} second${seconds === "1" ? "" : "s"}, after several wrong passwords. Try again then.`;

/** No bridge at the path that was asked. At the product's own path it is another address or the other product. */
export const noBridge = ({ product, bridgePath }: RefusalContext): ActivemqError =>
  new ActivemqError(
    "connection",
    bridgePath === product.bridgePath
      ? `No bridge answers under ${bridgePath}, where ${product.name} has it. Check Host and Port, and whether this is ${product.other}. Behind a gateway, Bridge path is the whole path.`
      : `No bridge answers under ${bridgePath}. Check Bridge path: ${product.name} has it under ${product.bridgePath}.`,
  );

/** The failure of an answer whose HTTP status is not 200. */
export function refusalOfStatus({ status, text, retryAfter }: Refused, context: RefusalContext): ActivemqError {
  if (status === 401) return new ActivemqError("authentication", WRONG_PASSWORD);
  if (status === 403) return context.product.forbidden(text.trim());
  // A page of a console that takes no POST answers 405.
  if (status === 404 || status === 405) return noBridge(context);
  if (status === 429) {
    const seconds = /^[1-9][0-9]{0,5}$/.exec(retryAfter ?? "")?.[0];
    return new ActivemqError("database", seconds === undefined ? TOO_OFTEN : lockedFor(seconds));
  }
  return new ActivemqError(
    "connection",
    `The address answers with the status ${status}. Check Host and Port, and whether the broker is up.`,
  );
}

/** The name of an exception in front of the text it came with, which one of the two products writes and the other leaves out. */
const EXCEPTION = "(?:[A-Za-z0-9_.$]+ : )?";
const WRONG_ORIGIN = new RegExp(`^${EXCEPTION}Origin .* is not allowed to call this agent`, "s");
const INSECURE_ORIGIN = new RegExp(`^${EXCEPTION}Secure origin .* should not be processed over HTTP`, "s");
const NOT_AUTHORIZED = new RegExp(`^${EXCEPTION}User not authorized to access`);
const FORBIDDEN = new RegExp(`^${EXCEPTION}(?:Operation|Reading attribute) .*forbidden for MBean`, "s");
const MISSING = /^javax\.management\.(?:InstanceNotFoundException|AttributeNotFoundException)$/;
const BAD_SELECTOR = /^(?:jakarta|javax)\.jms\.InvalidSelectorException$/;
const BAD_FILTER = new RegExp(`^${EXCEPTION}AMQ229020:`);
const BAD_NUMBER = "java.lang.NumberFormatException";

function quoted(error: string, secretForms: readonly string[]): string {
  const [line = ""] = serverText(error, secretForms)
    .trim()
    .split(/[\r\n]/, 1);
  const shown = shownSentence(line);
  return shown.length > MAX_QUOTED ? `${shown.slice(0, MAX_QUOTED).toWellFormed()}...` : shown;
}

function refusalOf403(error: string, request: BridgeRequest, context: RefusalContext): ActivemqError | undefined {
  const { product, sentOrigin } = context;
  if (WRONG_ORIGIN.test(error)) {
    return new ActivemqError(
      "connection",
      `The broker does not take requests with the origin ${sentOrigin}. ${product.originHelp}`,
    );
  }
  if (INSECURE_ORIGIN.test(error)) {
    return new ActivemqError(
      "connection",
      "The broker takes an https:// origin over TLS alone. Write Origin with http://.",
    );
  }
  if (NOT_AUTHORIZED.test(error)) {
    return new ActivemqError("permission", `This user may not ${request.does}. ${product.roles}`);
  }
  if (FORBIDDEN.test(error)) {
    return new ActivemqError(
      "permission",
      `The broker's own policy, conf/jolokia-access.xml, does not allow ${request.body.operation ?? `to ${request.does}`}.`,
    );
  }
  return undefined;
}

/** The failure of a request the bridge refused: `reply` is its part of the answer. */
export function refusalOfReply(reply: JsonObject, request: BridgeRequest, context: RefusalContext): ActivemqError {
  const { product, opening, secretForms } = context;
  const error = typeof reply.error === "string" ? reply.error : "";
  const type = typeof reply.error_type === "string" ? reply.error_type : "";
  if (reply.status === 403) {
    const refusal = refusalOf403(error, request, context);
    if (refusal !== undefined) return refusal;
  }
  if (reply.status === 404 && MISSING.test(type)) {
    return opening
      ? new ActivemqError(
          "connection",
          `This is the bridge of another product: ${product.name} is not here. Choose ${product.other} for it, or check Port.`,
        )
      : new ActivemqError("query", "The broker has nothing of this name.", "missing");
  }
  if (BAD_SELECTOR.test(type) || BAD_FILTER.test(error)) return new ActivemqError("query", INVALID_FILTER);
  if (type === BAD_NUMBER) return new ActivemqError("database", NOT_A_NUMBER, "not-a-number");
  const words = quoted(error, secretForms);
  return new ActivemqError(
    "database",
    words === "" ? `The broker refused to ${request.does}.` : `The broker refused to ${request.does}: ${words}`,
  );
}
