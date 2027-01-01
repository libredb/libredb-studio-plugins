/**
 * The only module that sends a request to the catalog. It takes a request of the closed table by name (requests.ts) and
 * sends it over the SDK's byte transport, never following a redirect. A request is sent again in one case: the catalog
 * refused a token that can be asked for anew, and then once.
 *
 * An answer is bounded in bytes, values, depth and time before it is parsed. The sign-in ends here: no other module
 * holds the header it is sent in, and an answer that repeats a secret is not handed on.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { type ByteResponse, createByteTransport, type RequestSigner } from "@libredb/provider-sdk/net";
import { parseExact } from "@libredb/provider-sdk/values";
import { MAX_DEPTH, MAX_PARTS, sizeOf } from "./answer";
import type { CatalogConfig } from "./catalog-config";
import type { ConnectionOptions, SignIn } from "./connection-options";
import { IcebergError, notIceberg } from "./errors";
import { refusalOf } from "./refusals";
import { type Catalog, ICEBERG_REQUESTS, type IcebergRequest, isAskable, targetOf } from "./requests";
import { holdsSecret } from "./secrets";
import { createTokens, type Tokens } from "./sign-in";
import { awsSigner } from "./sigv4";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";
import { transportRefusal } from "./transport-refusals";

/** Requests open at once; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
/** The most one answer may hold. */
export const MAX_ANSWER_MIB = 24;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface Answer {
  /** The answer's JSON. */
  readonly body: unknown;
  /** The length of the answer's text. */
  readonly bytes: number;
  /** Its values, members and lists together. */
  readonly parts: number;
}

/** Sends one request within the time and the signal of the call it is for. */
export type Send = (request: IcebergRequest) => Promise<Answer>;

export interface Client {
  send(request: IcebergRequest, bounds: RequestBounds): Promise<Answer>;
  /** Takes what the catalog's configuration says of its addresses. Until then they are those of the protocol. */
  use(config: CatalogConfig): void;
  /** Whether an address can hold what `request` names. */
  canAsk(request: IcebergRequest): boolean;
  close(): void;
}

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const METADATA_TOO_LARGE = `The metadata of this table is larger than ${MAX_ANSWER_MIB} MiB or ${MAX_PARTS.toLocaleString("en-US")} values, which is about 28,000 snapshots. describe and list-refs read less of it. Expiring old snapshots makes it small again.`;
const TOO_MANY = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const LOOK_AT = "Check Host, Port and the network path.";
/** How a request in the clear ends at a port that speaks TLS: it is dropped, or answered with bytes that are no HTTP. */
const MAY_SPEAK_TLS = /^(?:ECONNRESET$|HPE_)/;
const LOOK_AT_MODE = "Check Host, Port and the network path, and choose an SSL mode if the server speaks TLS.";
const LOOK_AT_TLS = "Check Port, and the mode and the certificates under SSL / TLS.";
const CLOSED_MEANWHILE = "The connection was closed before the server answered.";
const SESSION_CLOSED = "The connection was closed before the request was sent.";
const HOLDS_SECRET = "The catalog's answer repeats a secret of this connection, so it is not shown.";

/** The protocol's own addresses, for the request that asks for the catalog's. */
const PROTOCOL: Catalog = { prefix: undefined, separator: "%1F" };

/** A signer that sends the token it was last handed. */
function bearer(first = ""): { readonly signer: RequestSigner; hold(token: string): void } {
  let held = first;
  return {
    signer: { headerNames: ["authorization"], sign: () => ({ authorization: `Bearer ${held}` }) },
    hold(token) {
      held = token;
    },
  };
}

interface Signing {
  readonly signer?: RequestSigner;
  readonly tokens?: Tokens;
  /** Hands the signer the token of a request that goes out next. */
  hold(token: string): void;
}

function signingOf(signIn: SignIn, egress: SocketEgress): Signing {
  const hold = (): void => undefined;
  switch (signIn.kind) {
    case "none":
      return { hold };
    case "token":
      return { signer: bearer(signIn.token).signer, hold };
    case "oauth":
      return { ...bearer(), tokens: createTokens(signIn, egress) };
    case "sigv4":
      return { signer: awsSigner(signIn.keys, signIn.signedFor), hold };
  }
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, authority, base, signIn } = options;
  const { signer, tokens, hold } = signingOf(signIn, egress);
  const transport = createByteTransport({
    origin,
    tls,
    authority,
    maxSockets: MAX_IN_FLIGHT,
    headers: { "user-agent": "LibreDB-Studio", accept: "application/json" },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    ...(signer === undefined ? {} : { signer }),
  });
  let catalog = PROTOCOL;
  let isClosed = false;
  const forms = (): readonly string[] => [...options.secretForms, ...(tokens?.forms() ?? [])];

  /** What an answer larger than it may be is refused with. */
  function tooLarge(request: IcebergRequest, otherwise: string): IcebergError {
    const isWhole = request.name === "table" && request.snapshots === "all";
    return new IcebergError("byte-budget-refusal", isWhole ? METADATA_TOO_LARGE : otherwise);
  }

  /** The JSON of an answer, or undefined for a text that is none: what that means depends on the status. */
  function parsed(text: string, request: IcebergRequest): { readonly body: unknown; readonly parts: number } {
    const { over, parts } = sizeOf(text);
    if (over === "depth") throw new IcebergError("byte-budget-refusal", TOO_DEEP);
    if (over !== undefined) throw tooLarge(request, TOO_MANY);
    try {
      return { body: parseExact(text), parts };
    } catch {
      return { body: undefined, parts };
    }
  }

  function answerOf({ status, contentEncoding, bytes }: ByteResponse, request: IcebergRequest): Answer {
    if (contentEncoding !== null && contentEncoding !== "identity") throw notIceberg({ status });
    const text = bytes.toString("utf8");
    const { body, parts } = parsed(text, request);
    const secretForms = forms();
    if (status !== 200) throw refusalOf({ status, text, body }, request, { signIn: signIn.kind, secretForms });
    if (body === undefined) throw notIceberg({ status });
    if (holdsSecret(text, secretForms)) throw new IcebergError("connection", HOLDS_SECRET);
    return { body, parts, bytes: bytes.length };
  }

  async function once(request: IcebergRequest, signal: AbortSignal): Promise<Answer> {
    const { method } = ICEBERG_REQUESTS[request.name];
    const target = targetOf(request, base, catalog);
    const maxResponseBytes = MAX_ANSWER_MIB * 1_048_576;
    return answerOf(await transport.request({ method, target, signal, maxResponseBytes }), request);
  }

  async function signed(request: IcebergRequest, signal: AbortSignal): Promise<Answer> {
    if (tokens === undefined) return once(request, signal);
    const token = await tokens.get(signal);
    hold(token);
    try {
      return await once(request, signal);
    } catch (error) {
      if (!(error instanceof IcebergError) || error.facts.status !== 401) throw error;
      tokens.refused(token);
    }
    hold(await tokens.get(signal));
    return once(request, signal);
  }

  return {
    async send(request, { signal, timeoutMs }) {
      if (isClosed) throw new IcebergError("connection", SESSION_CLOSED);
      if (timeoutMs <= 0) throw new IcebergError("timeout", NO_TIME);
      const late = AbortSignal.timeout(Math.ceil(timeoutMs));
      try {
        return await signed(request, AbortSignal.any([signal, late]));
      } catch (error) {
        if (!(error instanceof TransportFailure)) throw error;
        if (isClosed) throw new IcebergError("connection", CLOSED_MEANWHILE);
        if (error.failureKind === "too-large") throw tooLarge(request, TOO_LARGE);
        const hasCertificate = tls === null ? undefined : tls.cert !== undefined;
        throw transportRefusal(error, {
          forms: forms(),
          hasCertificate,
          lookAt: tls === null && MAY_SPEAK_TLS.test(error.code ?? "") ? LOOK_AT_MODE : LOOK_AT,
          lookAtTls: LOOK_AT_TLS,
          timeoutMs,
        });
      }
    },
    use({ prefix, separator }) {
      catalog = { prefix, separator };
    },
    canAsk: (request) => isAskable(request, base, catalog),
    close() {
      isClosed = true;
      tokens?.close();
      transport.close();
    },
  };
}
