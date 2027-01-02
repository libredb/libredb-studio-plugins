/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's byte transport, the one that sends a form with a name that stands twice: never a redirect followed, never an
 * address of an answer dialled. A request is sent once more only where the server refused a token that was asked for,
 * which may have been taken back before its time.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The credential ends here and in sign-in.ts:
 * no other module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { type ByteResponse, type ByteTransport, createByteTransport } from "@libredb/provider-sdk/net";
import { MAX_DEPTH, MAX_PARTS, parseWritten, scan, textOf } from "./answer";
import type { ConnectionOptions, Endpoint, TokenAddress } from "./connection-options";
import { asSentence, FhirError, notAskedFor, notFhir, sessionClosed } from "./errors";
import { holdsSecret } from "./held-secret";
import { REFRESH_TIMEOUT_MS } from "./refresh";
import { issuedRefused, quotedText, refusalOf, tokenRefusalOf } from "./refusals";
import { FHIR_ROUTES, type FhirRequest, targetOf, TOKEN_ROUTE } from "./routes";
import { secretForms } from "./server-text";
import { createAuthorization } from "./sign-in";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
const MAX_ANSWER_MIB = 32;
const MIB = 1_048_576;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** The most its whole call may take, which a failure names where a request ran out of what was left of it. */
  readonly callMs?: number;
}

export interface Answer {
  /** The answer's JSON. */
  readonly body: unknown;
  /** About what the parsed answer takes in memory, which is many times its text where its values are small. */
  readonly weight: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: FhirRequest) => Promise<Answer>;

export interface Client {
  send(request: FhirRequest, bounds: RequestBounds): Promise<Answer>;
  /** A text of the server's as a sentence may hold it, without the values `hides`. */
  quotes(text: string, hides?: readonly string[]): string;
  close(): void;
}

const MOST_BYTES = `larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const CANCELLED = "The request was cancelled.";
const CLOSED_MEANWHILE = "The connection was closed before the server answered.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so nothing goes to another address. Enter the final address as Host, Port and Base path.";
const TOKEN_REDIRECTED =
  "The token address answered with a redirect, which is not followed, so the client secret goes nowhere else. Enter the final address as Token address.";
const HOLDS_SECRET =
  "The server's answer repeats what this connection signs in with, so it is not shown. Name the other elements in _elements, or sign in with another credential.";
/** What one value of an answer takes in memory beside its text: a key and a value of a map, with room to spare. */
const PART_BYTES = 64;

const FORM = "application/x-www-form-urlencoded";
const HEADERS = Object.freeze({
  "user-agent": "LibreDB-Studio",
  accept: "application/fhir+json",
  // A server may answer a search again from a store of its own, without the records added since.
  "cache-control": "no-cache",
});
const TOKEN_HEADERS = Object.freeze({ "user-agent": "LibreDB-Studio", accept: "application/json" });

/** What is said of a call whose time ended, also where that was before its last request went out. */
function notWithin(callMs: number, who = "The server"): string {
  const count = Math.max(1, Math.round(callMs / 1_000));
  return `${who} did not answer within ${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}.`;
}

const formOf = (text: string) => ({ bytes: Buffer.from(text, "utf8"), contentType: FORM });

/** The JSON of an answer, or undefined for bytes that are none: what that means depends on the status. */
function parsed({ contentEncoding, bytes }: ByteResponse): { text: string; body: unknown; parts: number } {
  // No other encoding was asked for, so the bytes are not those of the text then.
  const text = contentEncoding === null || contentEncoding === "identity" ? bytes.toString("utf8") : "";
  const { over, parts } = scan(text);
  if (over === "parts") throw new FhirError("byte-budget-refusal", TOO_MANY_PARTS);
  // No smaller part of the same records nests less, so it is asked for no second time.
  if (over === "depth") throw new FhirError("database", TOO_DEEP);
  try {
    return { text, body: parseWritten(text), parts };
  } catch {
    return { text, body: undefined, parts };
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { basePath, signIn } = options;
  /** The header the next request is written with. */
  let header: string | undefined;
  const transport = transportTo(options, { headers: HEADERS, maxSockets: MAX_IN_FLIGHT, authorization: () => header });
  const tokens = signIn.by === "token" ? tokenTransport(signIn.address) : undefined;
  const authorization = createAuthorization(signIn, (signal) => askForToken(signal));
  let closed = false;

  /** A transport whose every socket is dialled through the egress service, and whose requests carry `authorization`. */
  function transportTo(
    { origin: to, tls, authority }: Endpoint,
    {
      headers,
      maxSockets,
      authorization: current,
    }: { headers: Readonly<Record<string, string>>; maxSockets: number; authorization: () => string | undefined },
  ): ByteTransport {
    return createByteTransport({
      origin: to,
      tls,
      authority,
      maxSockets,
      headers,
      requestHeaderNames: ["prefer"],
      // A search and the request for a token, the two rows of the tables in routes.ts that are no GET.
      writeMethods: ["POST"],
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      ...(signIn.by === "nothing"
        ? {}
        : { signer: { headerNames: ["authorization"], sign: () => ({ authorization: current() ?? "" }) } }),
    });
  }

  function tokenTransport(address: TokenAddress) {
    const to = { headers: TOKEN_HEADERS, maxSockets: 1, authorization: () => address.authorization };
    return { address, transport: transportTo(address, to) };
  }

  const secrets = (): readonly string[] => [...options.secrets, ...authorization.tokens()];
  const withheld = (hides: readonly string[] = []) => ({ secretForms: secretForms(secrets()), hides });

  /** The package's failure for a request that did not complete. */
  function worded(failure: TransportFailure, request: FhirRequest | "token", callMs: number): FhirError {
    const toToken = request === "token";
    const reason = asSentence(quotedText(failure.message, withheld(toToken ? [] : request.hides)));
    const fields = toToken ? "Token address" : "Host, Port, SSL / TLS";
    const isOne = !toToken && (request.route === "record" || request.route === "version");
    switch (failure.failureKind) {
      case "timeout":
        return new FhirError("timeout", notWithin(callMs, toToken ? "The token address" : undefined));
      case "aborted":
        return closed ? new FhirError("connection", CLOSED_MEANWHILE) : new FhirError("cancelled", CANCELLED);
      case "too-large":
        return new FhirError("byte-budget-refusal", `${isOne ? "This record" : "The answer"} is ${MOST_BYTES}`);
      case "redirect":
        return new FhirError("connection", toToken ? TOKEN_REDIRECTED : REDIRECTED);
      case "tls":
        return new FhirError(
          "connection",
          `${reason} Check that ${toToken ? "the token address" : "the port"} speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        );
      default:
        return new FhirError("connection", `${reason} Check ${fields} and the network path.`);
    }
  }

  async function askForToken(signal: AbortSignal): Promise<unknown> {
    if (tokens === undefined) throw new Error("A typed credential is never asked for");
    const { address, transport: to } = tokens;
    try {
      const form = new URLSearchParams({ grant_type: "client_credentials" });
      if (address.scope !== undefined) form.set("scope", address.scope);
      const answer = await to.request({
        method: TOKEN_ROUTE.method,
        target: { path: address.path, query: "" },
        body: formOf(form.toString()),
        signal,
        maxResponseBytes: MIB,
      });
      const { status } = answer;
      const { body } = parsed(answer);
      if (status !== 200) throw tokenRefusalOf(status, body);
      return body;
    } catch (error) {
      throw error instanceof TransportFailure ? worded(error, "token", REFRESH_TIMEOUT_MS) : error;
    }
  }

  async function once(request: FhirRequest, signal: AbortSignal): Promise<Answer> {
    const { path, query } = targetOf(request);
    const answer = await transport.request({
      method: FHIR_ROUTES[request.route].method,
      target: { path: `${basePath}${path}` || "/", query },
      ...(request.form === undefined ? {} : { body: formOf(request.form), headers: { prefer: "handling=strict" } }),
      signal,
      maxResponseBytes: MAX_ANSWER_MIB * MIB,
    });
    const { status } = answer;
    const { text, body, parts } = parsed(answer);
    if (status !== 200) throw refusalOf(status, body, request, withheld(request.hides));
    if (textOf(body, "resourceType") === undefined) {
      throw request.route === "description" ? notFhir() : notAskedFor("The server's answer is not one of FHIR.");
    }
    if (holdsSecret(text, secrets())) throw new FhirError("connection", HOLDS_SECRET);
    return { body, weight: answer.bytes.length + parts * PART_BYTES };
  }

  return {
    quotes: (text, hides) => quotedText(text, withheld(hides)),
    async send(request, { signal, timeoutMs, callMs = timeoutMs }) {
      if (closed) throw sessionClosed();
      if (signal.aborted) throw new FhirError("cancelled", CANCELLED);
      if (timeoutMs <= 0) throw new FhirError("timeout", callMs > 0 ? notWithin(callMs) : NO_TIME);
      const timed = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]);
      /** Sends the request with the header of now, and answers the refusal of a token that another may take the place of. */
      const attempt = async (): Promise<Answer | FhirError> => {
        const own = await authorization.get(timed);
        header = own;
        try {
          return await once(request, timed);
        } catch (error) {
          const isRefused = error instanceof FhirError && error.refused?.status === 401;
          if (!isRefused || own === undefined || !authorization.refused(own)) throw error;
          return error;
        }
      };
      try {
        const first = await attempt();
        if (!(first instanceof FhirError)) return first;
        const second = await attempt();
        if (!(second instanceof FhirError)) return second;
        throw issuedRefused();
      } catch (error) {
        throw error instanceof TransportFailure ? worded(error, request, callMs) : error;
      }
    },
    close() {
      closed = true;
      authorization.close();
      transport.close();
      tokens?.transport.close();
    },
  };
}
