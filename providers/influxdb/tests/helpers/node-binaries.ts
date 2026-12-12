/**
 * The Node binaries a runtime case runs its child under: each binary NODE_TRANSPORT_NODES lists, split on the path
 * delimiter, or else the `node` on PATH, so the suite's Node 24 and the image-node workflow's run on the Node release of
 * Studio's image both run it. A list naming no binary, and no node on PATH, are refused by name.
 */
import { delimiter } from "node:path";

export function nodeBinaries(): string[] {
  const listed = process.env.NODE_TRANSPORT_NODES;
  if (listed !== undefined) {
    const binaries = listed.split(delimiter).filter((entry) => entry !== "");
    if (binaries.length === 0) throw new Error("NODE_TRANSPORT_NODES is set and lists no Node binary");
    return binaries;
  }
  const node = Bun.which("node");
  if (node === null) throw new Error("No Node binary: set NODE_TRANSPORT_NODES or put Node 24 or later on PATH");
  return [node];
}
