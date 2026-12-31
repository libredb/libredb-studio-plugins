/**
 * What an answer that is no success becomes. The server's words hold names and stack traces, so they are read for the
 * case they stand for and never quoted.
 */
import { memberOf, parseExact, scan } from "./answer";
import { PulsarError } from "./errors";
import { type PulsarRequest, requestOf } from "./requests";

/** The most of a refusal that is read. */
const MAX_READ = 65_536;

export const REDIRECTED =
  "The address answers with a redirect, and Studio does not follow it. Either another broker serves this topic: enter the address of the Pulsar proxy. Or the address takes TLS alone: choose an SSL mode under SSL / TLS.";
const SIGN_IN = "The server refused the sign-in: it is missing, wrong or has expired.";
const NO_TOPIC = "The topic does not exist.";
const NO_TOPIC_NOW = "The topic does not exist, or the server cannot read it now.";
const NO_NAMESPACE = "The namespace or its tenant does not exist.";
const NOT_HERE = "This namespace is not in the cluster of this address. Connect to a cluster it is in.";
const NO_SCHEMA = "This topic has no schema.";
const NO_SCHEMA_BY_NAME = "The server does not give the schema of a topic with such a name.";
const NO_ROUTE = "The server does not know this request. It may be older than Pulsar 4.0, or no Pulsar at all.";
const NO_SETTINGS = "The server gives no settings of this topic.";
const HAS_PARTITIONS = "This topic has partitions. Give partition.";
const NOT_TAKEN = "The server does not take this name.";
const NOT_NOW = "The server or its proxy cannot answer now.";

/** An answer with another status than a success. */
export interface Refused {
  readonly status: number;
  /** What the server gives as its reason, or undefined where the answer is a page of the web server's or empty. */
  readonly reason: string | undefined;
}

/** The reason in an answer's body, which is JSON where Pulsar itself refuses. */
export function reasonOf(body: Buffer): string | undefined {
  const text = body.toString("utf8", 0, MAX_READ);
  if (!text.startsWith("{") || scan(text).over !== undefined) return undefined;
  try {
    const reason = memberOf(parseExact(text), "reason");
    return typeof reason === "string" ? reason : undefined;
  } catch {
    return undefined;
  }
}

function notFound({ reason }: Refused, request: PulsarRequest): PulsarError {
  if (reason === undefined) return new PulsarError("connection", NO_ROUTE, "route");
  if (request.name === "schema" && reason.startsWith("Schema")) return new PulsarError("query", NO_SCHEMA, "schema");
  return "topic" in request && !/^(?:Namespace|Tenant)\b/.test(reason)
    ? new PulsarError("query", NO_TOPIC, "topic")
    : new PulsarError("query", NO_NAMESPACE, "namespace");
}

export function refusalOf(refused: Refused, request: PulsarRequest): PulsarError {
  const { status, reason } = refused;
  if (status === 401 && reason === undefined) return new PulsarError("authentication", SIGN_IN);
  if (status === 401 || status === 403) {
    return new PulsarError("permission", `This user may not ${requestOf(request.name).does}.`);
  }
  if (status === 404) return notFound(refused, request);
  if (status === 500 && reason === undefined && (request.name === "partitions" || request.name === "internal-info")) {
    return new PulsarError("query", NO_TOPIC_NOW, "topic");
  }
  if (status === 412 && reason?.startsWith("Namespace missing local cluster") === true) {
    return new PulsarError("query", NOT_HERE);
  }
  // 405 where a server keeps no settings for a topic, 412 where the name before a partition's number is one's as well.
  if ((status === 405 || status === 412) && "topic" in request && requestOf(request.name).setting === true) {
    return new PulsarError("query", NO_SETTINGS, "settings");
  }
  if (status === 405 && "topic" in request) return new PulsarError("query", HAS_PARTITIONS);
  // Some names with a percent sign are refused for the schema alone.
  if (status === 412 && request.name === "schema") return new PulsarError("query", NO_SCHEMA_BY_NAME, "schema");
  if (status === 412) return new PulsarError("query", NOT_TAKEN);
  if (status >= 502 && status <= 504) return new PulsarError("database", NOT_NOW);
  return new PulsarError("database", `The server failed to answer the request (status ${status}).`);
}
