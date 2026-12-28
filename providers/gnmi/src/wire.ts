/**
 * The one door to the driver. `provider.ts` reaches it by one literal `import("./wire")`, so importing the package's
 * entry, which Studio does at start for every provider it bundles, loads no gRPC code.
 */
export { readConnectionOptions } from "./connection-options";
export { createGnmiClient } from "./grpc-client";
