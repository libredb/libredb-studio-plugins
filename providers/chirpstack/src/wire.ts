/**
 * The driver's side of the package's lazy boundary: the record imports this module by one literal `import("./wire")`
 * when a session opens, so importing the package's entry loads no gRPC client, no grpc-js, no protobufjs and no
 * descriptor. No other module imports grpc-client.ts or connection-options.ts for its values;
 * tests/unit/seam-guard.test.ts and the build's own checks hold that.
 */
export { readConnection } from "./connection-options";
export { openClient } from "./grpc-client";
