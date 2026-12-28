/**
 * The call's socket egress service, as the gRPC channel asks it: the channel asks the source once with the target's
 * bare host and dials only addresses the answered lookup gave, so nothing is dialled past the service, and a call
 * without the service dials nothing.
 *
 * A refusal of the service is Studio's own answer and reaches the caller as the very object. Each one is recorded here,
 * so the error table can tell it from every other failure. The one error of the answered lookup that is not a refusal
 * is the resolver's own, told apart by `syscall: "getaddrinfo"`, which Node and Bun set on every `dns.lookup` failure:
 * that is a name nobody answers, which the table words as a target that could not be reached.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { configError } from "./errors";

type EgressLookup = ReturnType<SocketEgress["lookup"]>;

/** The lookup source the SDK's gRPC channel takes. */
export type EgressLookupSource = (host: string) => EgressLookup;

export const NO_EGRESS_SERVICE =
  "This call carries no socket egress service, so the gNMI provider dials nothing: Studio's host passes the service on every call.";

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
 * The channel's lookup source over `service`, every refusal of it recorded.
 *
 * @throws {GnmiFailure} When the call carries no egress service.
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
