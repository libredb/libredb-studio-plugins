/**
 * The driver's side of the package's lazy boundary: the record reaches the client by one literal `import("./wire")`
 * when a connection opens, so the package's entry loads no gRPC, no protobuf and no descriptor before that.
 */
export { openSpannerClient } from "./client";
export { ResultBudget } from "./part-decoder";
