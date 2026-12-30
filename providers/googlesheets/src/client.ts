/**
 * The only module that sends a request. It takes one of the closed table (operations.ts) and sends it to Google's own
 * host over the SDK's text transport: never a redirect followed, never an address of an answer used, and with a token
 * that only this module and google-token.ts hold, in a header and never in an address.
 *
 * A request is sent again once and for one reason: Google refused the token, which may have been taken back before its
 * time. Nothing is sent again after a used up quota, a fault of the server, a lost answer or a time that ran out.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed, and is of the spreadsheet asked for.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, type HttpOrigin, type RequestSigner } from "@libredb/provider-sdk/net";
import { refusesParse } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { configError, SheetsError } from "./errors";
import { createTokens } from "./google-token";
import { API_HOST, type HttpRequest, type ReadRequest, requestOf, TOKEN_HOST } from "./operations";
import { notGoogle, refusalOf, tokenRefusalOf } from "./refusals";
import { CANCELLED, CLOSED, NO_TIME, type RequestBounds, signalOf, stopOf } from "./refresh";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

export type JsonObject = Readonly<Record<string, unknown>>;
type WithoutId<Request> = Request extends unknown ? Omit<Request, "spreadsheetId"> : never;
/** A request of the client's own spreadsheet. */
export type SheetRequest = WithoutId<ReadRequest>;
/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: SheetRequest) => Promise<JsonObject>;

export interface Client {
  send(request: SheetRequest, bounds: RequestBounds): Promise<JsonObject>;
  /** Signs in where no token is held. */
  signIn(bounds: RequestBounds): Promise<void>;
  /** The milliseconds since Google last answered a read, or undefined where a later one failed. */
  sinceHeard(): number | undefined;
  /** The reads this client sent within the last minute, refused ones and repeats among them. */
  readsOfTheMinute(): number;
  close(): void;
}

/** Where the two hosts are reached. */
export interface Origins {
  readonly token: HttpOrigin;
  readonly api: HttpOrigin;
}

export interface ClientInput {
  readonly options: ConnectionOptions;
  readonly origins: Origins;
  readonly egress: SocketEgress;
}

/** The longest address sent; `heads` and `columns` keep under it. */
export const MAX_ADDRESS = 8_000;
const MINUTE_MS = 60_000;
/** The most of an error's body that is read. */
const MAX_ERROR_BYTES = 1_048_576;

const TOO_LARGE = "The answer is larger than one request may take. Read fewer columns or rows.";
const TOO_DEEP = "The answer nests deeper than any answer of the Google Sheets API does.";
const REDIRECTED = "The address answered with a redirect, which is not followed, so the token goes nowhere else.";
const TOO_LONG_ADDRESS = "The request would be longer than Google takes in one address.";

const seconds = (ms: number): string => {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
};

/** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
function parsed(text: string): unknown {
  const refused = refusesParse(text);
  if (refused === "depth") throw new SheetsError("byte-budget-refusal", TOO_DEEP);
  if (refused === "parts") throw new SheetsError("byte-budget-refusal", TOO_LARGE, { tooLarge: true });
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The body of a refusal, where it is short enough to be one of Google's. */
const refusalBody = (text: string): unknown => {
  if (text.length > MAX_ERROR_BYTES || refusesParse(text) !== null) return undefined;
  return parsed(text);
};

/** The package's failure for a request that did not complete. The transport's own words are left where they are. */
function worded({ failureKind }: TransportFailure, host: string, timeoutMs: number): SheetsError {
  switch (failureKind) {
    case "timeout":
      return new SheetsError("timeout", `Google did not answer within ${seconds(timeoutMs)}.`);
    case "aborted":
      return new SheetsError("cancelled", CANCELLED);
    case "too-large":
      return new SheetsError("byte-budget-refusal", TOO_LARGE, { tooLarge: true });
    case "redirect":
      return new SheetsError("connection", REDIRECTED);
    case "encoding":
      return notGoogle();
    case "tls":
      return new SheetsError(
        "connection",
        `The certificate of ${host} was not accepted. It must name the host and be signed by an authority the Studio server trusts.`,
      );
    default:
      return new SheetsError(
        "connection",
        `The connection to ${host} could not be made or was lost. Check the network path of the Studio server.`,
      );
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient({ options, origins, egress }: ClientInput): Client {
  const { spreadsheetId, key } = options;
  let closed = false;
  let heardAt: number | undefined;
  /** When each read of the last minute was written. */
  let sent: number[] = [];

  const transportOf = (origin: HttpOrigin, signer?: RequestSigner) =>
    createTextTransport({
      origin,
      tls: origin.scheme === "https" ? { rejectUnauthorized: true, identity: origin.host } : null,
      maxSockets: 1,
      headers: { accept: "application/json", "user-agent": "LibreDB-Studio" },
      ...(signer === undefined ? {} : { signer }),
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const withinMinute = (now: number): number[] => sent.filter((at) => now - at < MINUTE_MS);
  /** One request at a time, as Google advises, and the token its next one carries. */
  const lane = () => {
    let token = "";
    const transport = transportOf(origins.api, {
      headerNames: ["authorization"],
      sign: () => {
        const now = Date.now();
        sent = [...withinMinute(now), now];
        return { authorization: `Bearer ${token}` };
      },
    });
    return { transport, hold: (next: string) => void (token = next) };
  };
  /** Cells have a lane of their own, so a check of the connection never waits behind a large block of them. */
  const cellReads = lane();
  const otherReads = lane();
  const signIn = transportOf(origins.token);

  /** Sends what the table made, and answers its status and text. */
  const exchange = async (
    transport: ReturnType<typeof transportOf>,
    origin: HttpOrigin,
    { method, host, path, query, form, timeoutMs: most, maxBytes }: HttpRequest,
    { signal, deadline }: RequestBounds,
  ) => {
    const timeoutMs = Math.min(most, deadline - Date.now());
    if (closed) throw new SheetsError("connection", CLOSED);
    if (signal.aborted) throw stopOf(signal);
    if (timeoutMs <= 0) throw new SheetsError("timeout", NO_TIME);
    const url = endpointUrl(origin, path, configError, new URLSearchParams(query.map((pair) => [...pair])));
    if (url.length > MAX_ADDRESS) throw new SheetsError("query", TOO_LONG_ADDRESS);
    try {
      return await transport.request({
        method,
        url,
        ...(form === undefined ? {} : { form }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        maxResponseBytes: maxBytes,
      });
    } catch (error) {
      if (!(error instanceof TransportFailure)) throw error;
      if (closed) throw new SheetsError("connection", CLOSED);
      if (error.failureKind === "aborted" && signal.aborted) throw stopOf(signal);
      throw worded(error, host, timeoutMs);
    }
  };

  const tokens = createTokens({
    key,
    now: Date.now,
    ask: async (assertion, signal) => {
      const request = requestOf({ operation: "token", assertion });
      const bounds = { signal, deadline: Date.now() + request.timeoutMs };
      const { status, text } = await exchange(signIn, origins.token, request, bounds);
      if (status !== 200) throw tokenRefusalOf({ status, body: refusalBody(text) });
      return parsed(text);
    },
  });

  const once = async (request: SheetRequest, bounds: RequestBounds, again: boolean): Promise<JsonObject> => {
    const { operation } = request;
    const token = await tokens.get(signalOf(bounds));
    const { transport, hold } = operation === "block" || operation === "heads" ? cellReads : otherReads;
    hold(token);
    const { status, text, retryAfter } = await exchange(
      transport,
      origins.api,
      requestOf({ ...request, spreadsheetId } as ReadRequest),
      bounds,
    );
    if (status === 200) {
      const body = parsed(text) as JsonObject | null | undefined;
      if (body?.spreadsheetId !== spreadsheetId) throw notGoogle();
      return body;
    }
    const refusal = refusalOf(operation, { status, body: refusalBody(text), retryAfter });
    if (refusal.facts.tokenRefused !== true) throw refusal;
    tokens.forget(token);
    if (!again) throw refusal;
    return once(request, bounds, false);
  };

  return {
    async send(request, bounds) {
      try {
        const body = await once(request, bounds, true);
        heardAt = performance.now();
        return body;
      } catch (error) {
        // A user's stop says nothing about Google; any other failure ends what an earlier answer was worth.
        if (!(error instanceof SheetsError && error.kind === "cancelled")) heardAt = undefined;
        throw error;
      }
    },
    async signIn(bounds) {
      await tokens.get(signalOf(bounds));
    },
    sinceHeard: () => (heardAt === undefined ? undefined : performance.now() - heardAt),
    readsOfTheMinute: () => withinMinute(Date.now()).length,
    close() {
      closed = true;
      tokens.close();
      for (const transport of [signIn, cellReads.transport, otherReads.transport]) transport.close();
    },
  };
}
