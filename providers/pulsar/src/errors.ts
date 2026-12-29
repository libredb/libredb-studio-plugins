/**
 * The package's failures, each carrying the contract kind Studio answers it as. No sentence repeats a word the user
 * typed, a text of the server or the address of another broker: the package has a sentence of its own for each case.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";

/** The contract kinds the package raises. */
export type PulsarErrorKind = Extract<
  ProviderErrorKind,
  | "database"
  | "config"
  | "connection"
  | "authentication"
  | "permission"
  | "query"
  | "offset-unsupported"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "timeout"
  | "cancelled"
>;

/** What a failure says is not there, where a caller goes on without it. */
export type Missing = "topic" | "namespace" | "schema" | "settings" | "route";

/** A failure of this package. */
export class PulsarError extends Error {
  constructor(
    readonly kind: PulsarErrorKind,
    message: string,
    readonly missing?: Missing,
  ) {
    super(message);
    this.name = "PulsarError";
  }
}

export function configError(message: string): PulsarError {
  return new PulsarError("config", message);
}

/** A request or a path refused before anything is sent; `sentence` says so itself. */
export function refusedBeforeSend(sentence: string): PulsarError {
  return new PulsarError("refused-before-send", sentence);
}

export function notPulsar(): PulsarError {
  return new PulsarError("connection", "The server is no Pulsar broker or proxy. Check Host and Port.");
}

/** Why `signal` stopped the work: the time of its call was over, or somebody stopped it. */
export function stopped(signal: AbortSignal): PulsarError {
  const { name } = (signal.reason ?? {}) as { name?: unknown };
  return name === "TimeoutError"
    ? new PulsarError("timeout", "The server did not answer within the time of the call.")
    : new PulsarError("cancelled", "The run was stopped.");
}

export function noAnswerIn(timeoutMs: number): PulsarError {
  const seconds = Math.max(1, Math.round(timeoutMs / 1_000));
  return new PulsarError("timeout", `The server did not answer in ${seconds} second${seconds === 1 ? "" : "s"}.`);
}

/** Whether `error` is the server's refusal of what the user may do. */
export function isPermissionRefusal(error: unknown): error is PulsarError {
  return error instanceof PulsarError && error.kind === "permission";
}

export function isMissing(error: unknown, what: Missing): error is PulsarError {
  return error instanceof PulsarError && error.missing === what;
}

/** What `asked` answers, or undefined where the user may not read it. */
export async function permitted<Answered>(asked: Promise<Answered>): Promise<Answered | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return undefined;
  }
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else as itself: a refusal of Studio's egress service, and a defect of the package.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof PulsarError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
