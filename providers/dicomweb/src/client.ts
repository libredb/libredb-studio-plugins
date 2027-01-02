/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport, which keeps the plain comma a list of values needs: never a redirect followed, never an address
 * of an answer dialled. A request is sent once more only where the archive refused a token that was asked for, which
 * may have been taken back before its time.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The credential ends here and in sign-in.ts:
 * no other module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { isObject, type JsonObject, MAX_DEPTH, MAX_PARTS, parseWritten, scan } from "./answer";
import type { ConnectionOptions, Endpoint, TokenAddress } from "./connection-options";
import { asSentence, configError, DicomwebError, notAskedFor, sessionClosed } from "./errors";
import { holdsSecret } from "./held-secret";
import { REFRESH_TIMEOUT_MS } from "./refresh";
import { issuedRefused, quotedText, refusalOf, tokenRefusalOf, warningIn } from "./refusals";
import { DICOMWEB_ROUTES, type DicomwebRequest, pathOf, TOKEN_ROUTE } from "./routes";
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
  readonly rows: readonly JsonObject[];
  /** About what they take in memory, which is many times their text where their values are small. */
  readonly weight: number;
  /** What the archive warns of beside them, as it was sent. */
  readonly said: string | undefined;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: DicomwebRequest) => Promise<Answer>;

export interface Client {
  send(request: DicomwebRequest, bounds: RequestBounds): Promise<Answer>;
  /** A text of the archive's as a sentence may hold it, without the values `hides`. */
  quotes(text: string, hides?: readonly string[]): string;
  close(): void;
}

const MOST_BYTES = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const CANCELLED = "The request was cancelled.";
const CLOSED_MEANWHILE = "The connection was closed before the archive answered.";
const REDIRECTED =
  "The archive answered with a redirect, which is not followed, so nothing goes to another address. Enter the final address as Host, Port and Base path.";
const TOKEN_REDIRECTED =
  "The token address answered with a redirect, which is not followed, so the client secret goes nowhere else. Enter the final address as Token address.";
const HOLDS_SECRET =
  "The archive's answer repeats what this connection signs in with, so it is not shown. Sign in with another credential.";
const NO_LIST = "The archive's answer is not one of DICOMweb.";
/** What one value of an answer takes in memory beside its text: a key and a value of a map, with room to spare. */
const PART_BYTES = 64;

const HEADERS = Object.freeze({
  "user-agent": "LibreDB-Studio",
  accept: "application/dicom+json",
  // A proxy may answer a search again from a store of its own, without the studies added since.
  "cache-control": "no-cache",
});
const TOKEN_HEADERS = Object.freeze({ "user-agent": "LibreDB-Studio", accept: "application/json" });

/** What is said of a call whose time ended, also where that was before its last request went out. */
function notWithin(callMs: number, who = "The archive"): string {
  const count = Math.max(1, Math.round(callMs / 1_000));
  return `${who} did not answer within ${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}.`;
}

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string): { readonly body: unknown; readonly parts: number } {
  const { over, parts } = scan(text);
  if (over === "parts") throw new DicomwebError("byte-budget-refusal", TOO_MANY_PARTS);
  // No smaller part of the same rows nests less, so it is asked for no second time.
  if (over === "depth") throw new DicomwebError("database", TOO_DEEP);
  return { body: parseWritten(text), parts };
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, basePath, signIn } = options;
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
  ) {
    return createTextTransport({
      origin: to,
      tls,
      authority,
      maxSockets,
      headers,
      responseHeaderNames: ["warning"],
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
  function worded(failure: TransportFailure, request: DicomwebRequest | "token", callMs: number): DicomwebError {
    const toToken = request === "token";
    const reason = asSentence(quotedText(failure.message, withheld(toToken ? [] : request.hides)));
    const fields = toToken ? "Token address" : "Host, Port, SSL / TLS";
    switch (failure.failureKind) {
      case "timeout":
        return new DicomwebError("timeout", notWithin(callMs, toToken ? "The token address" : undefined));
      case "aborted":
        return closed ? new DicomwebError("connection", CLOSED_MEANWHILE) : new DicomwebError("cancelled", CANCELLED);
      case "too-large":
        return new DicomwebError("byte-budget-refusal", MOST_BYTES);
      case "redirect":
        return new DicomwebError("connection", toToken ? TOKEN_REDIRECTED : REDIRECTED);
      case "tls":
        return new DicomwebError(
          "connection",
          `${reason} Check that ${toToken ? "the token address" : "the port"} speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        );
      default:
        return new DicomwebError("connection", `${reason} Check ${fields} and the network path.`);
    }
  }

  async function askForToken(signal: AbortSignal): Promise<unknown> {
    if (tokens === undefined) throw new Error("A typed credential is never asked for");
    const { address, transport: to } = tokens;
    try {
      const { status, text } = await to.request({
        method: TOKEN_ROUTE.method,
        url: endpointUrl(address.origin, address.path, configError),
        form: { grant_type: "client_credentials", ...(address.scope === undefined ? {} : { scope: address.scope }) },
        signal,
        maxResponseBytes: MIB,
      });
      const { body } = parsed(text);
      if (status !== 200) throw tokenRefusalOf(status, body);
      return body;
    } catch (error) {
      throw error instanceof TransportFailure ? worded(error, "token", REFRESH_TIMEOUT_MS) : error;
    }
  }

  async function once(request: DicomwebRequest, signal: AbortSignal): Promise<Answer> {
    const query = request.query === undefined || request.query === "" ? "" : `?${request.query}`;
    const { status, text, headers } = await transport.request({
      method: DICOMWEB_ROUTES[request.route].method,
      url: `${endpointUrl(origin, `${basePath}${pathOf(request)}`, configError)}${query}`,
      signal,
      maxResponseBytes: MAX_ANSWER_MIB * MIB,
    });
    const said = warningIn(headers.warning);
    if (status === 204) return { rows: [], weight: 0, said };
    const { body, parts } = parsed(text);
    if (status !== 200) throw refusalOf(status, body, request, withheld(request.hides));
    if (!Array.isArray(body) || !body.every(isObject)) throw notAskedFor(NO_LIST, { status });
    if (holdsSecret(text, secrets())) throw new DicomwebError("connection", HOLDS_SECRET);
    return { rows: body, weight: text.length + parts * PART_BYTES, said };
  }

  return {
    quotes: (text, hides) => quotedText(text, withheld(hides)),
    async send(request, { signal, timeoutMs, callMs = timeoutMs }) {
      if (closed) throw sessionClosed();
      if (signal.aborted) throw new DicomwebError("cancelled", CANCELLED);
      if (timeoutMs <= 0) throw new DicomwebError("timeout", callMs > 0 ? notWithin(callMs) : NO_TIME);
      const timed = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]);
      /** Sends the request with the header of now, and answers the refusal of a token that another may take the place of. */
      const attempt = async (): Promise<Answer | DicomwebError> => {
        const own = await authorization.get(timed);
        header = own;
        try {
          return await once(request, timed);
        } catch (error) {
          const isRefused = error instanceof DicomwebError && error.answered?.status === 401;
          if (!isRefused || own === undefined || !authorization.refused(own)) throw error;
          return error;
        }
      };
      try {
        const first = await attempt();
        if (!(first instanceof DicomwebError)) return first;
        const second = await attempt();
        if (!(second instanceof DicomwebError)) return second;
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
