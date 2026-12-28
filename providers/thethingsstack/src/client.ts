/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends one GET of
 * it with the API key as a bearer header, over the SDK's text transport: never another method, never a redirect
 * followed, never the same request twice.
 *
 * An answer is bounded in bytes, depth and time, and leaves here parsed and without its secret members (secrets.ts),
 * so no other module holds an answer the drop has not read.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { type AuthInfo, readAuthInfo } from "./auth-info";
import type { ConnectionOptions, Endpoint } from "./connection-options";
import { configError, NotFoundError, ThethingsstackError } from "./errors";
import { notTheThingsStack, refusalOf } from "./refusals";
import {
  type ListPage,
  MAIN_HOST_TEST,
  requestTarget,
  type RouteId,
  type RouteIds,
  THETHINGSSTACK_ROUTES,
} from "./routes";
import { AnswerTooDeepError, dropSecrets } from "./secrets";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once to one host; a further one waits inside its own time bound. */
const MAX_IN_FLIGHT = 4;

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface ServerAnswer {
  readonly body: Readonly<Record<string, unknown>>;
  /** For a list: how many records the server says there are in all, null where it says nothing. */
  readonly total: number | null;
  /** The names of the members left out of `body`, each fit for a sentence. */
  readonly dropped: readonly string[];
}

export interface Client {
  authInfo(bounds: RequestBounds): Promise<AuthInfo>;
  read(route: RouteId, ids: RouteIds, bounds: RequestBounds, page?: ListPage): Promise<ServerAnswer>;
  /**
   * Asks the main host for its answer where the registries are on a host of their own, since the open has then only
   * asked that one. It fails where the main host is not The Things Stack or does not know the key.
   */
  checkMainHost(bounds: RequestBounds): Promise<void>;
  close(): void;
}

const NO_API_KEY =
  "The server did not recognise this as an API key: it named no application, gateway, organization or user the key belongs to.";

const TWO_SERVERS =
  "The Identity Server host accepted this API key, and Host does not know it. Check that both belong to the same deployment of The Things Stack.";

/** Whether a success is The Things Stack's: a device with the ids that were asked for. */
function isMainHostTestDevice({ ids }: Readonly<Record<string, unknown>>): boolean {
  const { device_id: device, application_ids: application } = (ids ?? {}) as Record<string, unknown>;
  const id = (application as { application_id?: unknown } | null | undefined)?.application_id;
  return device === MAIN_HOST_TEST.device && id === MAIN_HOST_TEST.application;
}

function transportFor(endpoint: Endpoint, options: ConnectionOptions, egress: SocketEgress) {
  return createTextTransport({
    origin: endpoint.origin,
    tls: endpoint.tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: options.headers,
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
    responseHeaderNames: ["x-total-count", "x-rate-limit-retry"],
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // A body that is no JSON has no place in this API; what it means depends on the status, which the caller reads.
    return undefined;
  }
}

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

/** The package's failure for a request that did not complete. */
function worded(
  failure: TransportFailure,
  route: RouteId,
  timeoutMs: number,
  forms: readonly string[],
): ThethingsstackError {
  const reason = serverText(failure.message, forms);
  switch (failure.failureKind) {
    case "timeout":
      return timedOut(timeoutMs);
    case "aborted":
      return new ThethingsstackError("cancelled", "The read was cancelled.");
    case "too-large": {
      const mebibytes = THETHINGSSTACK_ROUTES[route].maxBytes / 1_048_576;
      return new ThethingsstackError(
        "byte-budget-refusal",
        `The answer is larger than ${mebibytes} MiB, the most one read takes. Ask for fewer rows.`,
      );
    }
    case "redirect":
      return new ThethingsstackError(
        "connection",
        "The server answered with a redirect, which is not followed, so the API key goes nowhere else. Enter the final address as Host, Port and Path prefix.",
      );
    case "tls":
      return new ThethingsstackError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    default:
      return new ThethingsstackError("connection", `${reason}. Check Host, Port and the network path.`);
  }
}

function timedOut(timeoutMs: number): ThethingsstackError {
  return new ThethingsstackError("timeout", `The server did not answer within ${seconds(timeoutMs)}.`);
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const main = transportFor(options.main, options, egress);
  const identity = options.identity === options.main ? main : transportFor(options.identity, options, egress);

  /** One request and its parsed answer, as the server wrote it. */
  async function send(route: RouteId, ids: RouteIds, { signal, timeoutMs }: RequestBounds, page?: ListPage) {
    if (timeoutMs <= 0) throw timedOut(0);
    const toIdentity = THETHINGSSTACK_ROUTES[route].server === "identity";
    const { origin } = toIdentity ? options.identity : options.main;
    const { pathname, params } = requestTarget(route, ids, page);
    try {
      const response = await (toIdentity ? identity : main).request({
        method: "GET",
        url: endpointUrl(origin, `${options.pathPrefix}${pathname}`, configError, params),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        maxResponseBytes: THETHINGSSTACK_ROUTES[route].maxBytes,
      });
      const body = parsed(response.text);
      if (response.status !== 200) {
        const retryAfter = response.headers["x-rate-limit-retry"];
        throw refusalOf(response.status, body, { route, ids, options, retryAfter });
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw notTheThingsStack();
      return { body: body as Record<string, unknown>, total: response.headers["x-total-count"] };
    } catch (error) {
      throw error instanceof TransportFailure ? worded(error, route, timeoutMs, options.secretForms) : error;
    }
  }

  return {
    async authInfo(bounds) {
      const info = readAuthInfo((await send("authInfo", {}, bounds)).body);
      if (info === undefined) throw new ThethingsstackError("authentication", NO_API_KEY);
      return info;
    },
    async read(route, ids, bounds, page) {
      const { body, total } = await send(route, ids, bounds, page);
      const dropped = new Set<string>();
      try {
        return {
          body: dropSecrets(body, dropped) as Record<string, unknown>,
          total: total !== null && /^\d{1,15}$/.test(total) ? Number(total) : null,
          dropped: Array.from(dropped, (name) => serverText(name, options.secretForms)),
        };
      } catch (error) {
        throw error instanceof AnswerTooDeepError ? notTheThingsStack() : error;
      }
    },
    async checkMainHost(bounds) {
      if (identity === main) return;
      try {
        const { body } = await send("networkDevice", MAIN_HOST_TEST, bounds);
        if (!isMainHostTestDevice(body)) throw notTheThingsStack();
      } catch (error) {
        if (!(error instanceof ThethingsstackError)) throw error;
        if (error.kind === "authentication") throw new ThethingsstackError("authentication", TWO_SERVERS);
        // Both are what The Things Stack answers a key it knows, by name.
        if (error.kind !== "permission" && !(error instanceof NotFoundError)) throw error;
      }
    },
    close() {
      main.close();
      identity.close();
    },
  };
}
