/**
 * The queries Studio writes for an object of the tree, and the package's function table. Each list of them is bounded,
 * since a node may have millions of edges, and the bound stands in the text for the user to change.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { notSent } from "./errors";
import { inBrackets } from "./names";

const NODES = 100;
/** How many edges of one node a query reads. */
const EDGES = 10;
const MAX_FIELDS = 20;

const EDGE = `(first: ${EDGES}) { uid }`;

/** The name of an object between angle brackets, or undefined for one no query can hold. */
const nameIn = (path: readonly string[]): string | undefined => inBrackets(path[0] ?? "");

/** `fields` of the nodes of a type. */
const nodesOfType = (name: string, fields: readonly string[]): string =>
  `{\n  nodes(func: type(${name}), first: ${NODES}) {\n${["uid", "dgraph.type", ...fields].map((field) => `    ${field}\n`).join("")}  }\n}`;

/** Every field of a type's nodes. */
function dgraphTable(path: readonly string[]): string | null {
  const name = nameIn(path);
  return name === undefined ? null : nodesOfType(name, [`expand(_all_) ${EDGE}`]);
}

/** A type's nodes with its first fields by name, so they are there to take out. */
function dgraphSelect(path: readonly string[], columns: readonly DialectRequestColumn[]): string | null {
  const name = nameIn(path);
  if (name === undefined) return null;
  const fields = columns.flatMap((column) => {
    // Angle brackets hold the name of a reverse edge behind its sign.
    const isReverse = column.name.startsWith("~");
    const written = inBrackets(isReverse ? column.name.slice(1) : column.name);
    if (column.name === "uid" || written === undefined) return [];
    return [`${isReverse ? "~" : ""}${written}${/^\[?uid\]?$/.test(column.type) ? ` ${EDGE}` : ""}`];
  });
  return fields.length === 0 ? dgraphTable(path) : nodesOfType(name, fields.slice(0, MAX_FIELDS));
}

/** The query of a row's action, and null for a name no query can hold. */
function dgraphRowAction(
  path: readonly string[],
  actionId: string,
  { kind }: { readonly kind: string },
): string | null {
  const name = nameIn(path);
  if (name === undefined) return null;
  const which = kind === "type" ? `type(${name})` : `has(${name})`;
  if (actionId === "count") return `{ nodes(func: ${which}) { count(uid) } }`;
  if (actionId === "nodes" && kind !== "type") {
    return `{ nodes(func: ${which}, first: ${NODES}) { uid dgraph.type ${name}${kind === "edge" ? ` ${EDGE}` : ""} } }`;
  }
  throw notSent("An object of Dgraph has no such action.");
}

/** The package's function table, by engine id and by the name the manifest states. */
export const DGRAPH_FUNCTIONS = Object.freeze({
  dgraph: Object.freeze({ dgraphTable, dgraphSelect, dgraphRowAction }),
});
