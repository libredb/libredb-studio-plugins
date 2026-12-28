/**
 * The requests Studio writes for an object. Studio calls them with the object's path alone, so they know no session:
 * on a target without Get the error names `once` as the word to use.
 *
 * A click on an object opens its source. The row's two actions read the object as rows, with everything below it,
 * which the source leaves out: one by Get, and one by Subscribe ONCE for a target that serves no Get. Studio offers
 * the other request here, one level of a node, for tables alone, and a dialect names it all the same.
 */
import type { DialectRowActionScope } from "@libredb/provider-sdk/calls";
import { parseKeysPath, requestPath } from "./paths";

const ROWS = 1000;
/** The key of the request each action writes. */
const ACTION_WAYS: ReadonlyMap<string, "get" | "once"> = new Map([
  ["read", "get"],
  ["once", "once"],
]);

function pathOf(path: readonly string[]): string {
  const node = path.at(-1) ?? "";
  // A folder of the Keys panel ends with its separator.
  return requestPath(parseKeysPath(node.endsWith("/") ? node.slice(0, -1) : node));
}

export function gnmiTreeRequest(path: readonly string[]): string {
  return JSON.stringify({ get: pathOf(path), depth: 1, limit: ROWS }, null, 2);
}

/** The request of a row's action, called with an action the manifest states for the object's kind. */
export function gnmiRowActionRequest(path: readonly string[], actionId: string, scope: DialectRowActionScope): string {
  const way = ACTION_WAYS.get(actionId);
  if (way === undefined || (scope.kind !== "node" && scope.kind !== "key")) {
    throw new Error("A gNMI node has no such action.");
  }
  return JSON.stringify({ [way]: pathOf(path), limit: ROWS }, null, 2);
}
