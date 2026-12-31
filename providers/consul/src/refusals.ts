/**
 * What an answer that is no success becomes. Consul says what was wrong in a line of text, and a transaction in a list
 * of errors; both are read here to tell the cases apart, and quoted only as `serverText` lets them through.
 */
import { memberOf } from "./answer";
import { asSentence, ConsulError, type ConsulErrorKind, unsettled } from "./errors";
import { type ConsulRequest, factsOf } from "./requests";
import { serverText } from "./server-text";
import { shownName, shownSentence } from "./shown";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;

const RESTRICTED =
  "This agent takes PUT requests only from the addresses in its allow_write_http_from. Values are read with PUT, so Studio can list keys here and cannot read them.";
const TOO_LARGE =
  "The value is larger than the server takes. Its limits are txn_max_req_len and kv_max_value_size, 512 KiB by default, which is about 393,000 bytes of data in one command. Nothing was changed.";
const LIMITED = "The server takes no more requests at this moment (request_limits). Run it again later.";
const NO_LEADER = "The datacenter has no leader now. Reads work with -stale.";
const NOT_KNOWN = "The server does not know this request. It may be older than 1.21, or not Consul.";
const SPEAKS_TLS = "The agent speaks TLS on this port. Choose an SSL mode.";
const PREFIX_FORM =
  "This version of Consul lists only prefixes of letters, digits and , _ . / - ? & =. Name a shorter prefix, or read the key with kv get.";
const WHOLE_TREE = "Every key under the prefix needs the right to write. Nothing was deleted.";

/** A character Consul answers in no address: it takes letters, marks, digits, punctuation, symbols and the space. */
const NOT_IN_ADDRESS = /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/u;

/** The name a request has in its address, or undefined. */
function nameIn(request: ConsulRequest): string | undefined {
  if ("service" in request) return request.service;
  if ("node" in request) return request.node;
  return request.name === "names" ? request.prefix : undefined;
}

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return shownSentence(serverText(text.trim(), secretForms).slice(0, MAX_QUOTED));
}

/** What the server says is wrong: the first error of a transaction, or the text itself. */
function saidIn(text: string, body: unknown): string {
  const errors = memberOf(body, "Errors");
  const what = Array.isArray(errors) ? memberOf(errors[0], "What") : undefined;
  return typeof what === "string" ? what : text;
}

function permissionSentence(request: ConsulRequest, said: string): string {
  if (request.name === "names" && said.includes("key:list")) {
    const where = request.prefix === "" ? "all keys" : `keys under ${shownName(request.prefix)}`;
    return `This token may not list ${where}. This agent asks for the policy list (enable_key_list_policy).`;
  }
  const sentence = `This token may not ${factsOf(request).does}.`;
  return request.name === "deleteTree" ? `${sentence} ${WHOLE_TREE}` : sentence;
}

/** Why a check of the index failed. The key is the one the user wrote. */
function staleSentence(request: ConsulRequest): string {
  if (request.name !== "put" && request.name !== "delete") return "The server refused the write. Nothing was changed.";
  const key = shownName(request.key);
  return request.name === "put" && /^0+$/.test(request.index ?? "")
    ? `The key ${key} exists already. Nothing was changed.`
    : `The key ${key} was changed since index ${request.index ?? ""}, or it does not exist. Read it again. Nothing was changed.`;
}

export interface Refused {
  readonly status: number;
  readonly text: string;
  /** The JSON of the text, or undefined for none. */
  readonly body: unknown;
}

/**
 * The failure an answer that is no success is thrown as.
 *
 * A proxy in front of the agent answers with pages of its own, also behind a write it passed on. So a write is told as
 * not carried out only where the words are Consul's, which are plain text or the errors of a transaction.
 */
export function refusalOf(
  { status, text, body }: Refused,
  request: ConsulRequest,
  { datacenter, secretForms }: { readonly datacenter: string | undefined; readonly secretForms: readonly string[] },
): ConsulError {
  const { writes, does } = factsOf(request);
  const said = saidIn(text, body);
  const words = said.trim() === "" ? undefined : asSentence(quotedText(said, secretForms));
  const refused = (kind: ConsulErrorKind, sentence: string) => new ConsulError(kind, sentence);
  const isPage = text.trimStart().startsWith("<");
  const says = (own: string): boolean => !isPage && said.includes(own);

  if (status === 403 && says("ACL not found")) {
    return refused("authentication", "The server does not know this ACL token, or it has expired.");
  }
  if ((status === 403 || status === 409) && says("Permission denied")) {
    return refused("permission", permissionSentence(request, said));
  }
  if (status === 403) {
    if (says("Access is restricted")) return refused("permission", RESTRICTED);
    if (says("Endpoint is blocked")) {
      return refused("permission", `This agent's block_endpoints closes the route that would ${does}.`);
    }
    return unsettled("permission", `The server refused to ${does}${words === undefined ? "." : `: ${words}`}`, writes);
  }
  if (status === 409 && says("index is stale")) return refused("query", staleSentence(request));
  if (status === 413) return refused("query", TOO_LARGE);
  if (status === 429) return unsettled("database", LIMITED, writes && !says("rate limit"));
  if (status === 405) return unsettled("connection", NOT_KNOWN, writes && !says("not allowed"));
  if (status === 404 && says("Invalid URL path")) return refused("connection", NOT_KNOWN);
  const name = nameIn(request);
  if (status === 400 && words === undefined && name !== undefined && NOT_IN_ADDRESS.test(name)) {
    return refused(
      "query",
      `The name ${shownName(name)} holds a character that Consul takes in no address, such as a no-break space or a mark of direction.`,
    );
  }
  if (status === 400 && says("HTTP request to an HTTPS server")) return refused("connection", SPEAKS_TLS);
  if (says("No path to datacenter")) {
    return refused("connection", `This agent knows no datacenter ${datacenter ?? "of this name"}.`);
  }
  if (request.name === "names" && said.includes("invalid key name")) return refused("query", PREFIX_FORM);
  if (said.includes("No cluster leader") || status === 503) return unsettled("database", NO_LEADER, writes);
  if (status >= 500) {
    if (said.includes("rpc error")) {
      return unsettled("connection", `The agent could not reach a server of the datacenter: ${words}`, writes);
    }
    return unsettled("database", words ?? "The server failed without a word.", writes);
  }
  if (words !== undefined && !isPage && (status === 400 ? body === undefined : status === 409 && said !== text)) {
    return refused("query", `The server does not take this ${writes ? "write" : "request"}: ${words}`);
  }
  return unsettled(
    "connection",
    `The server answered HTTP ${status} without a word of Consul. Check Host and Port.`,
    writes,
  );
}
