/**
 * The only module that sends a request, over the SDK's text transport: never a redirect followed, never the same
 * request twice. A statement is the body of a POST, and what it is run with stands in the address.
 *
 * There are two transports. One sends everything but what ends a statement and what asks whether a read ends: these
 * have sockets of their own, so none waits behind the statements it is for.
 *
 * An answer is read whole, bounded in bytes and parts before it is parsed, or in parts for the editor's rows. The
 * password ends here: no other module holds the header it is sent in.
 */
import { randomUUID } from "node:crypto";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  createTextTransport,
  endpointUrl,
  neverSent,
  type TextAnswerInParts,
  type TextResponseWithHeaders,
} from "@libredb/provider-sdk/net";
import { exceptionOf, isObject, jsonOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, notProton, TimeplusError } from "./errors";
import { errorOf, failureOf, quotedText, type RefusalContext, refusalOf } from "./refusals";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time. */
const MAX_IN_FLIGHT = 6;
/** Those that end a statement or ask of one, beside the others. */
const MAX_STOPS_IN_FLIGHT = 2;
const MAX_ANSWER_MIB = 16;
/** The longest text of an error that is read. */
const MAX_ERROR_BYTES = 4 * 1_048_576;
/** The native port, which answers no HTTP. */
const NATIVE_PORT = 8463;

/** What a runtime calls a connection that never came to be, so nothing was sent over it. */
const NO_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/** What the server lets a user change: everything, nothing at all, or every setting while nothing may be written. */
export type SettingsLevel = 0 | 1 | 2;

/** What the open found out, on which every later request depends. */
export interface Access {
  readonly level: SettingsLevel;
  readonly readOnly: boolean;
}

export interface ProtonRequest {
  readonly sql: string;
  /** The name of the statement on the server, for one that may have to be ended. */
  readonly queryId?: string;
  /**
   * Whether it reads a stream through a function (read-only.ts). On a read-only connection of a user who may write the
   * server then runs it as one of a user who may change settings and nothing else, and refuses it otherwise.
   */
  readonly readsStreamFunctions?: boolean;
}

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/** What ends a statement of the editor: its time is only told to the server, and its run ends it (stop.ts). */
export interface StatementBounds extends RequestBounds {
  /** Ends the request only until it can be written to a connection. */
  readonly signalUntilSent: AbortSignal;
  readonly run: NonNullable<RefusalContext["run"]>;
}

export interface Answer {
  /** The answer's JSON, an object, or undefined for an answer without a word. */
  readonly body: unknown;
  readonly bytes: number;
}

type NamedHeader = "x-timeplus-query-id" | "x-timeplus-format";
export type StatementAnswer = TextAnswerInParts<TextResponseWithHeaders<NamedHeader>>;

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: ProtonRequest) => Promise<Answer>;

export interface Client {
  readonly closed: boolean;
  /** What every request carries from now on. Before it, one carries no setting, which any user may send. */
  use(access: Access): void;
  send(request: ProtonRequest, bounds: RequestBounds): Promise<Answer>;
  /** `send` over the sockets kept for what ends a statement or asks of one. */
  sendAside(request: ProtonRequest, bounds: RequestBounds): Promise<Answer>;
  /** Sends one statement and answers once the head of its answer came, for a status that is a success. */
  sendForParts(request: ProtonRequest, bounds: StatementBounds): Promise<StatementAnswer>;
  /** What the server says of its own build, which it tells everyone, or undefined where it says nothing. */
  about(bounds: RequestBounds): Promise<unknown>;
  /** A failure of the transport while an answer is read in parts, as the package words it; any other as it is. */
  worded(error: unknown, timeoutMs: number): unknown;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const CLOSED = "The connection was closed while the request was out.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the Authorization header this connection signs in with, so it is not shown.";

/** What every statement of a user that may change settings is run with. */
const SETTINGS = Object.freeze({
  // A read answers what is stored and ends, whichever port it comes to.
  query_mode: "snapshot",
  max_query_size: "1100000",
  // A number stays apart from a text in a list, a map and a JSON value; its digits are kept as it is read (values.ts).
  output_format_json_quote_64bit_integers: "0",
  output_format_json_quote_decimals: "1",
  output_format_json_quote_denormals: "1",
  output_format_decimal_trailing_zeros: "1",
  output_format_json_escape_forward_slashes: "0",
});

/** The whole seconds the server is given for what may take `timeoutMs`. */
export const secondsFor = (timeoutMs: number): number => Math.max(1, Math.floor(timeoutMs / 1_000));

function parametersOf(
  { queryId, readsStreamFunctions }: ProtonRequest,
  database: string | undefined,
  access: Access | undefined,
  timeoutMs: number,
): URLSearchParams {
  const mayChange = access !== undefined && access.level !== 1;
  return new URLSearchParams({
    query_id: queryId ?? randomUUID(),
    ...(database === undefined ? {} : { database }),
    default_format: "JSONCompact",
    ...(mayChange ? { ...SETTINGS, max_execution_time: String(secondsFor(timeoutMs)) } : {}),
    ...(mayChange && access.level === 0 && access.readOnly
      ? { readonly: readsStreamFunctions === true ? "2" : "1" }
      : {}),
  });
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, authorization, secretForms, database } = options;
  const transportOf = (maxSockets: number) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: { "user-agent": "LibreDB-Studio", ...(authorization === undefined ? {} : { authorization }) },
      responseHeaderNames: ["x-timeplus-query-id", "x-timeplus-format"],
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const [work, aside] = [transportOf(MAX_IN_FLIGHT), transportOf(MAX_STOPS_IN_FLIGHT)];
  let closed = false;
  let access: Access | undefined;
  const credential = secretForms.length === 0 ? undefined : authorization?.slice("Basic ".length);
  const signedIn = authorization !== undefined;

  const worded = (error: unknown, timeoutMs: number): unknown => {
    if (!(error instanceof TransportFailure)) return error;
    const reason = asSentence(quotedText(error.message, secretForms));
    const lost = (kind: TimeplusError["kind"], sentence: string) =>
      new TimeplusError(kind, sentence, { unsettled: true });
    switch (error.failureKind) {
      case "timeout":
        return lost("timeout", `The server did not answer within ${secondsFor(timeoutMs)} s.`);
      case "aborted":
        if (closed) return lost("connection", CLOSED);
        return new TimeplusError("cancelled", "The request was cancelled.", {
          unsettled: true,
          neverSent: neverSent(error),
        });
      case "too-large":
        return new TimeplusError("byte-budget-refusal", TOO_LARGE);
      case "redirect":
        return lost("connection", REDIRECTED);
      case "tls":
        return new TimeplusError(
          "connection",
          `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        );
      case "unreachable":
        return new TimeplusError("connection", `${reason} Check Host, Port and the network path.`);
      default: {
        const check =
          origin.port === NATIVE_PORT
            ? `${NATIVE_PORT} is the native port: use 8123.`
            : "Check Host, Port and the network path.";
        return new TimeplusError("connection", `${reason} ${check}`, {
          unsettled: !NO_CONNECTION.has(error.code ?? ""),
        });
      }
    }
  };

  /** The request as the transport sends it, with the time the server gives a statement. */
  const prepared = (request: ProtonRequest, timeoutMs: number) => {
    if (timeoutMs <= 0)
      throw new TimeplusError("timeout", "No time was left to send the request.", { neverSent: true });
    return {
      method: "POST" as const,
      url: endpointUrl(origin, "/", configError, parametersOf(request, database, access, timeoutMs)),
      textBody: { contentType: "text/plain; charset=utf-8", text: request.sql },
    };
  };

  const sendOver =
    (transport: typeof work): Client["send"] =>
    async (request, { signal, timeoutMs }) => {
      try {
        const { status, text, headers } = await transport.request({
          ...prepared(request, timeoutMs),
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
          maxResponseBytes: MAX_ANSWER_MIB * 1_048_576,
        });
        const context = { secretForms, signedIn };
        if (status !== 200) throw refusalOf({ status, text }, context);
        if (headers["x-timeplus-query-id"] === null) throw notProton();
        const bytes = Buffer.byteLength(text, "utf8");
        if (text === "") return { body: undefined, bytes };
        const body = jsonOf(text);
        if (!isObject(body)) throw notProton();
        const exception = exceptionOf(body);
        if (exception !== undefined) {
          throw failureOf(errorOf(exception) ?? { code: 0, words: exception }, context);
        }
        if (credential !== undefined && text.includes(credential)) {
          throw new TimeplusError("connection", HOLDS_CREDENTIAL);
        }
        return { body, bytes };
      } catch (error) {
        throw worded(error, timeoutMs);
      }
    };

  return {
    get closed() {
      return closed;
    },
    use(found) {
      access = found;
    },
    send: sendOver(work),
    sendAside: sendOver(aside),
    async sendForParts(request, { timeoutMs, run, ...signals }) {
      try {
        const answer = await work.requestInParts({ ...prepared(request, timeoutMs), ...signals });
        if (answer.status !== 200) {
          const text = await answer.rest(MAX_ERROR_BYTES);
          throw refusalOf({ status: answer.status, text }, { secretForms, signedIn, run });
        }
        if (answer.headers["x-timeplus-query-id"] !== null) return answer;
        answer.close();
        throw notProton();
      } catch (error) {
        throw worded(error, timeoutMs);
      }
    },
    async about({ signal, timeoutMs }) {
      try {
        const { status, text } = await work.request({
          method: "GET",
          url: endpointUrl(origin, "/proton/info", configError),
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
          maxResponseBytes: 65_536,
        });
        return status === 200 ? jsonOf(text) : undefined;
      } catch (error) {
        throw worded(error, timeoutMs);
      }
    },
    worded,
    close() {
      closed = true;
      work.close();
      aside.close();
    },
  };
}
