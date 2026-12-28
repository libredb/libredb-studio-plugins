/** The endpoints and the egress services the package's tests dial a loopback listener with. */
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { type ConnectionInput, type HiveEndpoint, readConnectionOptions } from "../../src/connection-options";

/** A service whose lookup is the runtime's own, for a test that dials a loopback listener. */
export const LOOPBACK_EGRESS: SocketEgress = { lookup: () => dnsLookup as unknown as LookupFunction };

/** The endpoint of a loopback server, read from `connection` over the fields every test shares. */
export function endpointAt(
  port: number,
  connection: ConnectionInput["connection"] = {},
  rest: Partial<ConnectionInput> = {},
): HiveEndpoint {
  return readConnectionOptions({
    engine: "hive",
    connection: { host: "127.0.0.1", port, ...connection },
    ...rest,
  });
}
