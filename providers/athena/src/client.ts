/**
 * The only module that sends a request. It takes an operation of the closed table by name (operations.ts) and sends it
 * as one signed POST over the SDK's text transport: never a redirect followed, and sent again only where the server
 * throttled it, which means that it did nothing.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. What the credentials are used for ends
 * here: no other module holds the signer.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, sigV4Signer } from "@libredb/provider-sdk/net";
import { ANSWER_MAX_DEPTH, ANSWER_MAX_PARTS, refusesParse } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { AthenaError, configError } from "./errors";
import { OF_A_STATEMENT, type OperationName } from "./operations";
import { notAthena, refusalOf, THROTTLED_CODE } from "./refusals";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";
import { pause } from "./wait";

/** The most statements of a connection that run at once. */
export const MAX_STATEMENTS = 4;
/** Requests of every other kind open at once; a further one waits inside its own time bound. */
const MAX_OTHERS = 4;
const MAX_ANSWER_MIB = 32;
/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;
/** The pauses before a throttled request is sent again; after the last one it fails. */
const THROTTLE_PAUSES_MS: readonly number[] = Object.freeze([250, 500, 1_000]);

/** What ends a request. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  /** Ends it as `signal` does, but only until the request can be written: one that may be on its way is not ended by it. */
  readonly untilSent?: AbortSignal;
  /** When the call it is for must have ended, in epoch milliseconds. */
  readonly deadline: number;
}

export type JsonObject = Readonly<Record<string, unknown>>;

export interface AthenaRequest {
  readonly operation: OperationName;
  readonly body: JsonObject;
}

export interface Answer {
  readonly body: JsonObject;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: AthenaRequest) => Promise<Answer>;

export interface Client {
  send(request: AthenaRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

const TOO_LARGE_PAGE = `A page of the result is larger than ${MAX_ANSWER_MIB} MiB. Select fewer or narrower columns.`;
const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} values, the most one request may take. Select fewer columns.`;
const TOO_DEEP = `The answer nests deeper than ${ANSWER_MAX_DEPTH} levels, which no answer of Athena's does.`;
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the access key goes nowhere else. Enter the final address as Host and Port.";

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string): unknown {
  const refused = refusesParse(text);
  if (refused !== null) {
    const sentence = refused === "parts" ? TOO_MANY_PARTS : TOO_DEEP;
    throw new AthenaError("byte-budget-refusal", sentence, { unsettled: true });
  }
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
function worded(failure: TransportFailure, operation: OperationName, timeoutMs: number, forms: readonly string[]) {
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout": {
      const facts = { unsettled: true, passing: true };
      return new AthenaError("timeout", `The server did not answer within ${seconds(timeoutMs)}.`, facts);
    }
    case "aborted":
      return new AthenaError("cancelled", CANCELLED, { unsettled: true });
    case "too-large":
      return new AthenaError("byte-budget-refusal", operation === "GetQueryResults" ? TOO_LARGE_PAGE : TOO_LARGE, {
        unsettled: true,
      });
    case "redirect":
      return new AthenaError("connection", REDIRECTED);
    case "tls":
      return new AthenaError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    case "unreachable":
      return new AthenaError("connection", `${reason}. Check Host, Port and the network path.`, { passing: true });
    default:
      return new AthenaError("connection", `${reason}. Check Host, Port and the network path.`, {
        unsettled: !failure.neverSent,
        passing: true,
      });
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, region, credentials, secretForms } = options;
  const signer = sigV4Signer({ credentials, region, service: "athena", clock: () => new Date() });
  const transportOf = (maxSockets: number) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: { "user-agent": "LibreDB-Studio" },
      requestHeaderNames: ["x-amz-target"],
      responseHeaderNames: ["x-amzn-errortype"],
      jsonContentType: "application/x-amz-json-1.1",
      signer,
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const statements = transportOf(MAX_STATEMENTS);
  const others = transportOf(MAX_OTHERS);
  const url = endpointUrl(origin, "/", configError);
  let closed = false;

  const once = async ({ operation, body }: AthenaRequest, bounds: RequestBounds): Promise<Answer> => {
    const { signal, untilSent, deadline } = bounds;
    if (closed) throw new AthenaError("connection", CLOSED);
    if (signal.aborted || untilSent?.aborted === true) throw new AthenaError("cancelled", CANCELLED);
    const timeoutMs = Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now());
    if (timeoutMs <= 0) throw new AthenaError("timeout", "No time was left to send the request.");
    const transport = OF_A_STATEMENT.has(operation) ? statements : others;
    try {
      const { status, text, headers } = await transport.request({
        method: "POST",
        url,
        headers: { "x-amz-target": `AmazonAthena.${operation}` },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        ...(untilSent === undefined ? {} : { signalUntilSent: untilSent }),
        maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
      });
      const answer = parsed(text);
      if (status !== 200) {
        throw refusalOf(status, answer, { operation, secretForms, errorType: headers["x-amzn-errortype"] });
      }
      if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw notAthena();
      return { body: answer as JsonObject, bytes: Buffer.byteLength(text, "utf8") };
    } catch (error) {
      if (!(error instanceof TransportFailure)) throw error;
      // The signal that ends a request only while it waits is what ended this one, so nothing of it left.
      if (error.failureKind === "aborted" && !signal.aborted) throw new AthenaError("cancelled", CANCELLED);
      throw worded(error, operation, timeoutMs, secretForms);
    }
  };

  return {
    async send(request, bounds) {
      const { signal, untilSent } = bounds;
      for (const pauseMs of THROTTLE_PAUSES_MS) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- a throttled request is sent again after a pause, one at a time.
          return await once(request, bounds);
        } catch (error) {
          if (!(error instanceof AthenaError) || error.facts.code !== THROTTLED_CODE) throw error;
        }
        // What ended meanwhile is read by the next attempt, before a byte of it is written.
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await pause(pauseMs, ...(untilSent === undefined ? [signal] : [signal, untilSent]));
      }
      return once(request, bounds);
    },
    close() {
      closed = true;
      statements.close();
      others.close();
    },
  };
}
