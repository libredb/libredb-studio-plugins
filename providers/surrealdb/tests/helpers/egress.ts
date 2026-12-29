/**
 * Stand-ins for the socket egress service Studio's host hands every call, for the package's tests.
 *
 * `PASS_THROUGH_EGRESS` answers the runtime's own lookup for every host, so a loopback server is reached; a test
 * that holds the service's refusal builds one with `refusingEgress`. Studio's address rule is Studio's, held by its own
 * tests: these stand-ins decide nothing.
 */
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";

/** Every host dials through the runtime's own lookup. */
export const PASS_THROUGH_EGRESS: SocketEgress = Object.freeze({
  lookup: () => dnsLookup as unknown as LookupFunction,
});

/**
 * A service that refuses: `when: "literal"` throws `refusal` when it is asked, as the host's service does for an
 * address literal it refuses, and `when: "resolved"` answers a lookup that hands `refusal` to the socket, as it does
 * for a name that resolves to a refused address. `asked` records each host it was asked for.
 */
export function refusingEgress(
  refusal: Error,
  when: "literal" | "resolved",
): SocketEgress & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    lookup(host) {
      asked.push(host);
      if (when === "literal") throw refusal;
      return ((_hostname: string, _options: unknown, callback: (error: Error | null) => void) =>
        queueMicrotask(() => callback(refusal))) as unknown as LookupFunction;
    },
  };
}

/** A service that answers this machine for any name, so a name no resolver knows reaches a server of the test. */
export function loopbackEgress(): SocketEgress & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    lookup(host) {
      asked.push(host);
      return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) =>
        queueMicrotask(() =>
          options.all === true ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4),
        )) as unknown as LookupFunction;
    },
  };
}
