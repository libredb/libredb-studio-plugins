/**
 * The only module that sends a request to the account. It takes a row of the closed table by name (requests.ts) and
 * sends it over the SDK's transports, one for each service: blobs and queues over the one that can send GET and HEAD
 * alone, tables over the one that answers text, as the place a table goes on from can be longer than the first hands
 * back. No redirect is followed, and no request is sent twice but for one case: an application's token the service no
 * longer takes is exchanged for a new one, once.
 *
 * An answer is bounded in bytes and time. The sign-in ends here: no other module holds the key, the SAS or a token.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createByteTransport, createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import type { Service } from "./account-host";
import type { Answer } from "./answer";
import type { ConnectionOptions, SignIn } from "./connection-options";
import { AzureError, CANCELLED, CLOSED, configError, refusedBeforeSend } from "./errors";
import { refusalOf } from "./refusals";
import { type AzureRequest, isSameResource, type RequestTarget, type Resource, resourceOf, targetOf } from "./requests";
import { secretForms, serverText } from "./server-text";
import { createSigner, type Signing } from "./signing";
import { createTokens, type Entra, entraOf, type Tokens } from "./token";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** The version of the services' API every request names. */
export const API_VERSION = "2021-12-02";

/** Requests open at once to each service; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;
const TARGET_MAX = 16_384;
const MIB = 1_048_576;
/** The largest answers: of a table, of a list, of a peek, and of what has no body but its refusal. */
const TABLE_ANSWER_MAX = 20 * MIB;
const LIST_ANSWER_MAX = 16 * MIB;
const PEEK_ANSWER_MAX = 4 * MIB;
const REFUSAL_MAX = 65_536;
/** The tokens of an application a text of the server is searched for: the one in use and those before it. */
const TOKENS_KNOWN = 4;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** The most its whole call may take, which a failure names where a request ran out of what was left of it. */
  readonly callMs?: number;
  /** Whether the connection is being opened, so that a refusal says what to check of its fields. */
  readonly opening?: boolean;
}

/** Sends one request within the time and the signal of the call it is for, and within `withinMs` where that is less. */
export type Send = (request: AzureRequest, withinMs?: number) => Promise<Answer>;

export interface Client {
  send(request: AzureRequest, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

/** The headers of an answer about blobs and queues the package reads. */
const BYTE_ANSWER_HEADERS = [
  ...["etag", "last-modified", "content-length", "content-range", "content-disposition", "content-language"],
  ...["cache-control", "content-md5", "server", "x-ms-error-code", "x-ms-blob-type", "x-ms-creation-time"],
  ...["x-ms-access-tier", "x-ms-access-tier-inferred", "x-ms-access-tier-change-time", "x-ms-archive-status"],
  ...["x-ms-lease-state", "x-ms-lease-status", "x-ms-blob-public-access", "x-ms-has-immutability-policy"],
  ...["x-ms-has-legal-hold", "x-ms-version-id", "x-ms-server-encrypted", "x-ms-approximate-messages-count"],
  ...["x-ms-sku-name", "x-ms-account-kind", "x-ms-is-hns-enabled"],
] as const;
export const METADATA_PREFIX = "x-ms-meta-";
const TEXT_ANSWER_HEADERS = [
  "x-ms-continuation-nexttablename",
  "x-ms-continuation-nextpartitionkey",
  "x-ms-continuation-nextrowkey",
  "x-ms-error-code",
  "server",
] as const;

const TOO_LONG = `The request is longer than ${TARGET_MAX.toLocaleString("en-US")} bytes. Shorten the filter.`;
const NO_TLS =
  "The port answers without TLS, or with one that does not fit. For a server without TLS choose SSL mode disable.";
const REDIRECTED = "The server answered with a redirect, which is not followed. Check Host.";

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

const noAnswerWithin = (ms: number): AzureError =>
  new AzureError("timeout", `The server did not answer within ${seconds(ms)}.`);

function answerMax(request: AzureRequest): number {
  switch (request.row) {
    case "tables":
    case "entities":
      return TABLE_ANSWER_MAX;
    case "containers":
    case "blobs":
    case "queues":
      return LIST_ANSWER_MAX;
    case "peek":
      return PEEK_ANSWER_MAX;
    case "bytes":
      return Math.max(request.to - request.from + 1, REFUSAL_MAX);
    default:
      return REFUSAL_MAX;
  }
}

function tooLarge(request: AzureRequest): AzureError {
  const most = `The answer is larger than ${Math.round(answerMax(request) / MIB)} MiB, the most one request may take.`;
  const less = {
    entities: " Set a smaller limit, or name the properties in select.",
    blobs: " Set a smaller limit.",
    peek: " Set a smaller limit.",
  } as Readonly<Record<string, string>>;
  return new AzureError("byte-budget-refusal", `${most}${less[request.row] ?? ""}`);
}

const PLURAL: Readonly<Record<Service, string>> = { blob: "blobs", queue: "queues", table: "tables" };

/** The answer of either transport before its status is read. */
interface Received extends Answer {
  readonly status: number;
}

type Carry = (target: RequestTarget, query: string, signal: AbortSignal, most: number) => Promise<Received>;

const NO_BYTES = Buffer.alloc(0);

/** The client of one connection, `entra` standing in for Microsoft Entra ID in a test. It opens no socket yet. */
export function createClient(options: ConnectionOptions, egress: SocketEgress, entra?: Entra): Client {
  const { account, basePath, emulator, services, signIn, only } = options;
  const tokens: Tokens | undefined =
    signIn.method === "application" ? createTokens(signIn, entra ?? entraOf(signIn, egress)) : undefined;
  /** The token the next request is signed with, which was taken for it or for one beside it since. */
  let bearer = signIn.method === "token" ? signIn.token : "";
  /** The newest tokens, each with its forms, in the order they came. */
  const issued = new Map<string, readonly string[]>();
  let closed = false;

  const forms = (): readonly string[] => [...options.secretForms, ...[...issued.values()].flat()];

  async function takeToken(signal: AbortSignal): Promise<void> {
    if (tokens === undefined) return;
    bearer = await tokens.get(signal);
    if (!issued.has(bearer)) issued.set(bearer, secretForms([bearer]));
    for (const old of [...issued.keys()].slice(0, -TOKENS_KNOWN)) issued.delete(old);
  }

  const connection = (service: Service) => ({
    ...services[service],
    maxSockets: MAX_IN_FLIGHT,
    headers: { "user-agent": "LibreDB-Studio", "x-ms-version": API_VERSION },
    lookup: (host: string) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    signer: createSigner(
      service,
      account,
      signingOf(signIn, () => bearer),
    ),
  });

  /** Blobs and queues: this transport was built without a method that writes, so it has none. */
  function bytesOf(service: "blob" | "queue"): { readonly carry: Carry; close(): void } {
    const transport = createByteTransport({
      ...connection(service),
      requestHeaderNames: ["x-ms-range", "if-match"],
      responseHeaders: { names: BYTE_ANSWER_HEADERS, prefixes: [METADATA_PREFIX] },
    });
    return {
      async carry({ method, path, headers }, query, signal, maxResponseBytes) {
        const answer = await transport.request({ method, target: { path, query }, headers, signal, maxResponseBytes });
        const named = new Map<string, string>();
        for (const [name, value] of answer.headers) {
          const before = named.get(name);
          named.set(name, before === undefined ? value : `${before}, ${value}`);
        }
        if (answer.contentType !== null) named.set("content-type", answer.contentType);
        if (answer.contentEncoding !== null) named.set("content-encoding", answer.contentEncoding);
        return {
          status: answer.status,
          headers: named,
          headersCut: answer.headersTruncated,
          bytes: answer.bytes,
          text: "",
        };
      },
      close: () => transport.close(),
    };
  }

  /** Tables: this transport could send a write, so its method stands here and is not read from anywhere. */
  function textOf(): { readonly carry: Carry; close(): void } {
    const shared = connection("table");
    const { origin } = services.table;
    const transport = createTextTransport({
      ...shared,
      headers: {
        ...shared.headers,
        accept: "application/json;odata=minimalmetadata",
        dataserviceversion: "3.0",
        maxdataserviceversion: "3.0",
      },
      responseHeaderNames: TEXT_ANSWER_HEADERS,
      refusesUpgrade: true,
    });
    return {
      async carry({ path }, query, signal, maxResponseBytes) {
        const url = `${endpointUrl(origin, path, configError)}?${query}`;
        const { status, headers, text } = await transport.request({ method: "GET", url, signal, maxResponseBytes });
        const named = Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null);
        return { status, headers: new Map(named), headersCut: false, bytes: NO_BYTES, text };
      },
      close: () => transport.close(),
    };
  }

  const transports = { blob: bytesOf("blob"), queue: bytesOf("queue"), table: textOf() };

  /** The package's failure for a request that did not complete. */
  function worded(failure: TransportFailure, request: AzureRequest, service: Service, callMs: number): AzureError {
    const reason = serverText(failure.message, forms());
    const { origin } = services[service];
    switch (failure.failureKind) {
      case "timeout":
        return noAnswerWithin(callMs);
      case "aborted":
        return new AzureError("cancelled", CANCELLED);
      case "too-large":
        return tooLarge(request);
      case "redirect":
        return new AzureError("connection", REDIRECTED);
      case "tls":
        // Bun names a server that answers in the clear by the first code, Node.js by the second.
        if (emulator && /ERR_SSL_WRONG_VERSION_NUMBER|EPROTO/.test(reason)) return new AzureError("connection", NO_TLS);
        return new AzureError(
          "connection",
          `${reason}. Check that the port speaks TLS, that the certificate names ${origin.host}, and that its authority is given under SSL / TLS.`,
        );
      default:
        if (emulator && service !== "blob" && reason.includes("ECONNREFUSED")) {
          return new AzureError(
            "connection",
            `No answer from ${origin.host}:${origin.port}, where the ${PLURAL[service]} of Azurite are expected: they stand on the two ports after Port.`,
          );
        }
        if (!emulator && reason.includes("ENOTFOUND")) {
          return new AzureError(
            "connection",
            `No address was found for ${origin.host}. Check the account's name in Host, and that this machine resolves names in Azure. An account for blobs alone has no queues and no tables.`,
          );
        }
        return new AzureError(
          "connection",
          `${reason}. Check Host, Port and the network path.${origin.scheme === "http" ? " If the server speaks TLS, choose an SSL mode." : ""}`,
        );
    }
  }

  return {
    async send(request, { signal, timeoutMs, callMs = timeoutMs, opening = false }) {
      refuseOthers(request, only);
      const target = targetOf(request, basePath);
      const { service } = target;
      const query = [target.query, signIn.method === "sas" ? signIn.sas.query : ""]
        .filter((part) => part !== "")
        .join("&");
      if (target.path.length + 1 + query.length > TARGET_MAX) throw refusedBeforeSend(TOO_LONG);
      if (closed) throw new AzureError("connection", CLOSED);
      if (signal.aborted) throw new AzureError("cancelled", CANCELLED);
      if (timeoutMs <= 0) throw noAnswerWithin(callMs);
      // What is left of a run is a part of a millisecond too, which Node.js refuses as a time.
      const ended = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]);
      const most = answerMax(request);
      try {
        for (let again = tokens !== undefined; ; again = false) {
          // oxlint-disable-next-line no-await-in-loop -- a second round comes only after the first was refused.
          await takeToken(ended);
          const sentWith = bearer;
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const answer = await transports[service].carry(target, query, ended, most);
          if (answer.status === 200 || (answer.status === 206 && request.row === "bytes")) return answer;
          if (answer.status === 401) tokens?.drop(sentWith);
          if (answer.status === 401 && again) continue;
          const body = service === "table" ? Buffer.from(answer.text, "utf8") : answer.bytes;
          const context = { request, signIn, account, emulator, opening, secretForms: forms() };
          throw refusalOf({ status: answer.status, headers: answer.headers, body }, context);
        }
      } catch (error) {
        throw error instanceof TransportFailure ? worded(error, request, service, callMs) : error;
      }
    },
    close() {
      closed = true;
      tokens?.close();
      for (const transport of Object.values(transports)) transport.close();
    },
  };
}

function signingOf(signIn: SignIn, token: () => string): Signing {
  switch (signIn.method) {
    case "key":
      return { method: "key", key: signIn.key };
    case "sas":
      return { method: "sas" };
    default:
      return { method: "bearer", token };
  }
}

/** Holds a connection that is for one resource to it, whatever a request names. */
function refuseOthers(request: AzureRequest, only: Resource | undefined): void {
  if (only === undefined) return;
  const resource = resourceOf(request);
  if (resource !== undefined && isSameResource(resource, only)) return;
  throw refusedBeforeSend(`This connection reads ${only.kind}s/${only.name} alone.`);
}
