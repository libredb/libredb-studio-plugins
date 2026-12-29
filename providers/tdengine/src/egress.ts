/**
 * The call's socket egress service, as every socket of the package asks it: a socket dials through the lookup the
 * service answered for its host, and a call without the service dials nothing.
 *
 * A refusal of the service is Studio's own answer, never the server's, so it reaches the caller as the very object. The
 * service throws its refusal of a literal address before any socket, and the lookup it answers hands a socket its
 * refusal of a resolved one. Each is recorded, so it is told apart from a failure of the resolver, which carries
 * `syscall: "getaddrinfo"` on Node and on Bun and means a server that could not be reached.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { configError, recordEgressRefusal } from "./errors";

export const NO_EGRESS_SERVICE = "This call carries no egress service, so no connection was opened.";

/** The lookup a socket takes: the service's own type, so this module imports no socket module. */
export type EgressLookup = ReturnType<SocketEgress["lookup"]>;

function isResolverError(error: Error): boolean {
  return (error as { syscall?: unknown }).syscall === "getaddrinfo";
}

/**
 * The lookup the socket that dials `host` takes, every refusal of the service recorded.
 *
 * @throws {TdengineError} Where the call carries no egress service.
 * @throws The service's own refusal of a literal address, as the very object.
 */
export function egressLookup(service: SocketEgress | undefined, host: string): EgressLookup {
  if (service === undefined) throw configError(NO_EGRESS_SERVICE);
  let answered: EgressLookup;
  try {
    answered = service.lookup(host);
  } catch (error) {
    if (error instanceof Error) recordEgressRefusal(error);
    throw error;
  }
  return ((hostname: string, options: unknown, callback: (error: Error | null, ...rest: unknown[]) => void) =>
    (answered as (...args: unknown[]) => void)(hostname, options, (error: Error | null, ...rest: unknown[]) => {
      if (error && !isResolverError(error)) recordEgressRefusal(error);
      callback(error, ...rest);
    })) as EgressLookup;
}
