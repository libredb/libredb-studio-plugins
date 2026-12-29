/**
 * The only module that sends a request. It takes an operation of the closed table by name (operations.ts) and sends it
 * as one signed POST over the SDK's text transport: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. What the credentials are used for ends
 * here: no other module holds the signer.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, sigV4Signer } from "@libredb/provider-sdk/net";
import { ANSWER_MAX_DEPTH, ANSWER_MAX_PARTS, refusesParse } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, DynamodbError, unsettled } from "./errors";
import type { OperationName } from "./operations";
import { notDynamodb, refusalOf } from "./refusals";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
export const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 16;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export type JsonObject = Readonly<Record<string, unknown>>;

export interface DynamoRequest {
  readonly operation: OperationName;
  readonly body: JsonObject;
  /** Whether it changes an item, so that a request without an answer is said to have perhaps done so. */
  readonly writes?: boolean;
  /** Whether the body goes on from a page before, with a key the user did not write. */
  readonly continues?: boolean;
}

export interface Answer {
  readonly body: JsonObject;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: DynamoRequest) => Promise<Answer>;

export interface Client {
  send(request: DynamoRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take. Ask for fewer items with Limit, or for fewer attributes.`;
const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take. Ask for fewer items with Limit, or for fewer attributes.`;
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, which no answer of the DynamoDB API does.`;
const CLOSED = "The connection was closed before the request was sent.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the access key goes nowhere else. Enter the final address as Host and Port.";

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string, writes: boolean): unknown {
  const refused = refusesParse(text);
  if (refused !== null) throw unsettled("byte-budget-refusal", refused === "parts" ? TOO_MANY_PARTS : TOO_DEEP, writes);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

/** The package's failure for a request that did not complete. */
function worded(failure: TransportFailure, timeoutMs: number, writes: boolean, forms: readonly string[]) {
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout":
      return unsettled("timeout", `The server did not answer within ${seconds(timeoutMs)}.`, writes);
    case "aborted":
      return unsettled("cancelled", "The request was cancelled.", writes);
    case "too-large":
      return unsettled("byte-budget-refusal", TOO_LARGE, writes);
    case "redirect":
      return unsettled("connection", REDIRECTED, writes);
    case "tls":
      return new DynamodbError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    case "unreachable":
      return new DynamodbError("connection", `${reason}. Check Host, Port and the network path.`);
    default:
      return unsettled("connection", `${reason}. Check Host, Port and the network path.`, writes);
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, region, credentials, secretForms } = options;
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: { "user-agent": "LibreDB-Studio" },
    requestHeaderNames: ["x-amz-target"],
    jsonContentType: "application/x-amz-json-1.0",
    signer: sigV4Signer({ credentials, region, service: "dynamodb", clock: () => new Date() }),
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  const url = endpointUrl(origin, "/", configError);
  let closed = false;

  return {
    async send({ operation, body, writes = false, continues = false }, { signal, timeoutMs }) {
      if (closed) throw new DynamodbError("connection", CLOSED);
      if (signal.aborted) throw new DynamodbError("cancelled", "The request was cancelled.");
      if (timeoutMs <= 0) throw new DynamodbError("timeout", "No time was left to send the request.");
      try {
        const { status, text } = await transport.request({
          method: "POST",
          url,
          headers: { "x-amz-target": `DynamoDB_20120810.${operation}` },
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        const answer = parsed(text, writes);
        if (status !== 200) throw refusalOf(status, answer, { operation, continues, writes, secretForms });
        if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw notDynamodb(writes);
        return { body: answer as JsonObject, bytes: Buffer.byteLength(text, "utf8") };
      } catch (error) {
        throw error instanceof TransportFailure ? worded(error, timeoutMs, writes, secretForms) : error;
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
