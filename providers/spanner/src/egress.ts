/**
 * The call's socket egress service, which every socket of the package dials through: the channel and the sign-in take
 * their lookup from it, and an open without the service is refused before either is built.
 *
 * A refusal of the service is Studio's own answer and reaches the caller as the very object. Each one is recorded here,
 * so it is told from every other failure. The one error of the answered lookup that is not a refusal is the resolver's
 * own, told apart by `syscall: "getaddrinfo"`, which Node and Bun set on every `dns.lookup` failure: that is a name
 * nobody answers.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { configError } from "./errors";

type EgressLookup = ReturnType<SocketEgress["lookup"]>;

/** The lookup source the SDK's transports take. */
export type EgressLookupSource = (host: string) => EgressLookup;

export const NO_EGRESS_SERVICE =
  "This call carries no socket egress service, so the Spanner provider dials nothing: Studio's host passes the service on every call.";

const refusals = new WeakSet<Error>();

/** Whether `error` is a refusal of the call's egress service. */
export function isEgressRefusal(error: unknown): error is Error {
  return error instanceof Error && refusals.has(error);
}

function record(error: unknown): void {
  if (error instanceof Error) refusals.add(error);
}

function isResolverError(error: Error): boolean {
  return (error as { syscall?: unknown }).syscall === "getaddrinfo";
}

/**
 * The lookup source over `service`, every refusal of it recorded.
 *
 * @throws {SpannerError} When the call carries no egress service.
 */
export function egressLookupSource(service: SocketEgress | undefined): EgressLookupSource {
  if (service === undefined) throw configError(NO_EGRESS_SERVICE);
  return (host) => {
    let answered: EgressLookup;
    try {
      answered = service.lookup(host);
    } catch (error) {
      record(error);
      throw error;
    }
    return ((hostname: string, options: unknown, callback: (error: Error | null, ...rest: unknown[]) => void) =>
      (answered as (...args: unknown[]) => void)(hostname, options, (error: Error | null, ...rest: unknown[]) => {
        if (error && !isResolverError(error)) record(error);
        callback(error, ...rest);
      })) as EgressLookup;
  };
}
