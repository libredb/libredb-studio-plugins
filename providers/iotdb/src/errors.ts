/**
 * The package's failures, each carrying the contract kind Studio answers it as, and the sentences more than one module
 * raises. A text of the server's enters a sentence in `refusals.ts` alone, which cleans it first, and a text the user
 * typed only where the raising module says how it is shown.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type IotdbErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "authentication"
  | "permission"
  | "query"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "timeout"
  | "cancelled"
>;

/** A line, from 1, and a column of it, which each model counts its own way. */
export interface Place {
  readonly line: number;
  readonly column: number;
}

/** A failure of this package. */
export class IotdbError extends Error {
  constructor(
    readonly kind: IotdbErrorKind,
    message: string,
    /** The server's code, where an answer of the server is the failure. */
    readonly code?: number,
    /** Where the server could not read the text, as it counts lines and columns. */
    readonly place?: Place,
    /** The same in the user's own text, from 1 in UTF-16 code units. */
    readonly position?: number,
  ) {
    super(message);
    this.name = "IotdbError";
  }
}

/** A connection that ended with no word of the server's, whatever was being waited for. */
export class ConnectionLostError extends IotdbError {
  constructor() {
    super("connection", "The connection broke off before the server answered.");
    this.name = "ConnectionLostError";
  }
}

export function configError(message: string): IotdbError {
  return new IotdbError("config", message);
}

export function connectionError(message: string): IotdbError {
  return new IotdbError("connection", message);
}

/** A statement refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): IotdbError {
  return new IotdbError("refused-before-send", sentence);
}

/** What a statement that may have changed something is told with where nothing says how it ended. */
export const MAY_HAVE_RUN = "The statement may have been carried out. Look at the data before you run it again.";

/** A statement of a connection that writes, sent and ended without an answer that settles it. */
export function unsettled({ kind, message }: IotdbError): IotdbError {
  return new IotdbError(kind, `${message} ${MAY_HAVE_RUN}`);
}

/** A message that is not the protocol's, or not the answer to what was asked. */
export function unreadable(): IotdbError {
  return connectionError("The server sent a message this package cannot read.");
}

/** Why `signal` stopped a call: its time was over, or somebody ended it. */
export function stopped(signal: AbortSignal): IotdbError {
  const reason: unknown = signal.reason;
  if (reason instanceof IotdbError) return reason;
  return (reason as { name?: unknown } | undefined)?.name === "TimeoutError"
    ? new IotdbError("timeout", "The server did not answer within the time of the call.")
    : new IotdbError("cancelled", "The call was cancelled.");
}

/** Whether `error` is an answer of the server with one of these codes. */
export function hasCode(error: unknown, ...codes: readonly number[]): boolean {
  return error instanceof IotdbError && error.code !== undefined && codes.includes(error.code);
}

export const NOT_IOTDB = "The answer is not one of IoTDB. Check Host and Port.";
export const SESSION_CLOSED = "This connection was closed.";
export const UNANSWERED = "The server did not answer in time. Check Host and Port.";
export const SERVER_WITHOUT_TLS =
  "The server does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or turn on enable_thrift_ssl on the server.";
export const TLS_UNANSWERED =
  "The server did not answer the TLS greeting. It probably does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or turn on enable_thrift_ssl on the server.";
export const TLS_CLOSED =
  "The server closed the connection at the TLS greeting. It probably does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or turn on enable_thrift_ssl on the server.";
export const CLOSED_UNANSWERED =
  "The server closed the connection before it answered. If it has TLS on this port, choose a TLS mode.";
export const TLS_WANTED = "The server speaks TLS on this port. Choose a TLS mode under SSL / TLS.";
export const CLIENT_CERTIFICATE_WANTED = "The server asks for a client certificate. Give it under TLS.";
export const PART_TOO_LARGE =
  "One part of this result is larger than 64 MiB, the most this package reads. Name fewer columns.";

export function certificateUntrusted(endpoint: string): IotdbError {
  return connectionError(
    `${endpoint} presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.`,
  );
}

export function clientCertificateRefused(endpoint: string): IotdbError {
  return connectionError(
    `${endpoint} refused the TLS connection: check the client certificate and key under SSL / TLS.`,
  );
}

/** The refusals the call's egress service raised or handed a socket, which leave the package as the very object. */
const EGRESS_REFUSALS = new WeakSet<Error>();

export function recordEgressRefusal(error: Error): void {
  EGRESS_REFUSALS.add(error);
}

export function isEgressRefusal(error: unknown): error is Error {
  return error instanceof Error && EGRESS_REFUSALS.has(error);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof IotdbError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.code === undefined ? {} : { engineCode: String(error.code) }),
    ...(error.position === undefined ? {} : { position: error.position }),
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
