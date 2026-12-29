/**
 * The protocol over HTTP: each message is the body of one POST and its answer the body of the answer, through the SDK's
 * byte transport, which follows no redirect, sends nothing twice and dials through the call's egress service.
 *
 * The login is HTTP Basic on every request, set by the transport's signer. A cookie the server offers is not kept. What
 * a server writes in the body of a refusal is never quoted.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  type ByteResponse,
  createByteTransport,
  type HttpOrigin,
  neverSent,
  type TransportFailureKind,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import type { HiveEndpoint } from "./connection-options";
import { egressLookup } from "./egress";
import {
  configError,
  connectionError,
  HiveError,
  HTTP_LOGIN_EXPECTED,
  KERBEROS_ONLY,
  LOGIN_REFUSED,
  MalformedError,
  messageTooLarge,
  NO_THRIFT_ENDPOINT,
  REDIRECTED,
  stopped,
  UnsentError,
} from "./errors";
import { tlsFailure } from "./tls-failure";
import { MESSAGE_MAX_BYTES, type ThriftTransport } from "./transport";

const CONTENT_TYPE = "application/x-thrift";
/** One for the call that runs, one for the cancel that stops it. */
const MAX_SOCKETS = 2;

/** A request that did not complete, with the runtime's code where there is one. */
class RequestFailure extends Error {
  constructor(
    readonly failureKind: TransportFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "RequestFailure";
  }

  /** The code the SDK's sentence ends with, in brackets. */
  get code(): string | undefined {
    return /\(([A-Z][A-Z0-9_]*)\)/.exec(this.message)?.[1];
  }
}

const FAILURES: TransportFailures = Object.freeze({
  refusal: configError,
  failure: (kind: TransportFailureKind, message: string) => new RequestFailure(kind, message),
  unreachable: () => new RequestFailure("unreachable", "No answer"),
});

function worded(failure: RequestFailure, endpoint: HiveEndpoint): HiveError {
  switch (failure.failureKind) {
    case "too-large":
      return messageTooLarge();
    case "redirect":
      return connectionError(REDIRECTED);
    case "tls":
      return tlsFailure(endpoint.display, failure.code, endpoint.tls?.cert !== undefined);
    default:
      return connectionError(
        failure.code === "ECONNREFUSED"
          ? `Nothing listens on ${endpoint.display}: check Host and Port.`
          : `${endpoint.display} did not answer over HTTP: check Host, Port, Transport and SSL / TLS.`,
      );
  }
}

/** The body of a success, and the package's failure for every other answer. */
function bodyOf(response: ByteResponse, endpoint: HiveEndpoint): Buffer {
  switch (response.status) {
    case 200:
      // The transport asks for no encoding, so an encoded body is not the server's own answer.
      if (response.contentEncoding !== null && response.contentEncoding !== "identity") throw new MalformedError();
      return response.bytes;
    case 401:
      if (response.headers.some(([name, value]) => name === "www-authenticate" && /^negotiate\b/i.test(value))) {
        throw configError(KERBEROS_ONLY);
      }
      if (endpoint.auth === "none") throw configError(HTTP_LOGIN_EXPECTED);
      throw new HiveError("authentication", LOGIN_REFUSED);
    case 404:
    case 405:
      throw configError(NO_THRIFT_ENDPOINT);
    default:
      throw connectionError(`The server answered with HTTP status ${response.status}.`);
  }
}

function originOf({ host, port, tls }: HiveEndpoint): HttpOrigin {
  return { scheme: tls === null ? "http" : "https", host: host.includes(":") ? `[${host}]` : host, port };
}

export function createHttpTransport(endpoint: HiveEndpoint, egress: SocketEgress | undefined): ThriftTransport {
  const login = `Basic ${Buffer.from(`${endpoint.user}:${endpoint.password}`, "utf8").toString("base64")}`;
  const transport = createByteTransport({
    origin: originOf(endpoint),
    tls: endpoint.tls,
    maxSockets: MAX_SOCKETS,
    headers: {},
    lookup: () => egressLookup(egress, endpoint.host),
    failures: FAILURES,
    writeMethods: ["POST"],
    responseHeaders: { names: ["www-authenticate"] },
    ...(endpoint.auth === "password"
      ? { signer: { headerNames: ["authorization"], sign: () => ({ authorization: login }) } }
      : {}),
  });
  let closed = false;
  return {
    held: false,
    get closed() {
      return closed;
    },
    async call(message, signal) {
      try {
        const response = await transport.request({
          method: "POST",
          target: { path: `/${endpoint.path}`, query: "" },
          body: { bytes: message, contentType: CONTENT_TYPE },
          signal,
          maxResponseBytes: MESSAGE_MAX_BYTES,
        });
        return bodyOf(response, endpoint);
      } catch (error) {
        if (signal.aborted) throw neverSent(error) ? new UnsentError(stopped(signal)) : stopped(signal);
        throw error instanceof RequestFailure ? worded(error, endpoint) : error;
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
