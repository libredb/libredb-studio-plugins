/**
 * Driver values to JSON-safe values (Neo4j provider spec 3.4, revisions SR1, SR16, SR18).
 *
 * A record from neo4j-driver-lite holds class instances: 64-bit `Integer`s, temporal
 * classes of Integers, points, typed arrays, nodes, relationships and paths. None of
 * them serialises faithfully (`JSON.stringify` writes an Integer as `{low, high}`, NaN as
 * null, a byte array as an object), so every value is converted here, on the server,
 * before a row leaves the transport.
 *
 * Classes are recognised by the driver's own predicates, never by duck typing, and in a
 * fixed order: an Integer is checked before any object, a temporal value before a map.
 * Typed arrays other than Int8Array (the driver decodes a byte array as Int8Array or
 * Uint8Array and builds no other) keep their elements' values, signed or not: the
 * unsigned-byte rule is for bytes only.
 * Nothing loses precision: an Integer past 2^53 becomes its exact decimal string, a
 * temporal value its ISO-8601 text with nanoseconds and zone, a non-finite float its
 * name. Nodes, relationships and paths become the SDK's tagged graph forms (`@libredb/provider-sdk/values`).
 *
 * The cell bound (SR16) keeps one value from sinking a response: a top-level cell whose
 * converted JSON would exceed 1 MiB, or nest deeper than 32 levels, is replaced by a
 * short string, and the transport adds a warning naming the column. The depth is checked
 * during conversion, so a deep value is abandoned at level 33 rather than converted
 * whole. Measured: one cell holding a list of 10,000 maps of an Integer and a Date converts,
 * and measures in 17 to 33 ms (Bun 1.4.2). A cell is measured as the host measures its row, no further than a page
 * holds and without its text: a path writes a node at every visit, so its JSON can take hundreds of times what it takes
 * in memory. A large cell that is certain to be past the bound never becomes an
 * object: the scan of its record (record-scan.ts) hands a structure over in its place, which is answered here.
 */
import {
  isDate,
  isDateTime,
  isDuration,
  isInt,
  isLocalDateTime,
  isLocalTime,
  isNode,
  isPath,
  isPoint,
  isRelationship,
  isTime,
  isUnboundRelationship,
  isUUID,
  type Node,
  type Relationship,
  Vector,
} from "neo4j-driver-lite";
import { encodedRowBytesWithin } from "@libredb/provider-sdk/calls";
import {
  compactRecord,
  GRAPH_TAG,
  type GraphNodeJson,
  type GraphPathJson,
  type GraphRelationshipJson,
} from "@libredb/provider-sdk/values";
import {
  byteArrayValues,
  MAP_VALUES,
  MAX_CELL_DEPTH,
  MAX_CELL_JSON_BYTES,
  MAX_ROW_BYTES,
  type Replaced,
  WITHHELD,
  WITHHELD_REASONS,
} from "./record-scan";

export { MAX_CELL_DEPTH, MAX_CELL_JSON_BYTES };

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/** Thrown inside a bounded conversion the moment a container opens past the depth bound. */
class TooDeep extends Error {}

/** One conversion: the deepest level it may open, and how many values it made, counted as `MAX_ROW_VALUES` counts. */
interface Conversion {
  readonly limit: number;
  values: number;
}

function number(value: number): number | string {
  return Number.isFinite(value) ? value : String(value);
}

function bigint(value: bigint): number | string {
  return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value.toString();
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function properties(source: Record<string, unknown>, depth: number, conversion: Conversion): Record<string, unknown> {
  if (depth > conversion.limit) throw new TooDeep();
  const keys = Object.keys(source);
  if (keys.length > 0) conversion.values += keys.length + MAP_VALUES - 1;
  return compactRecord(keys.map((key) => [key, convert(source[key], depth + 1, conversion)]));
}

/** A node at `depth` holds its labels and properties one level down. */
function node(value: Node, depth: number, conversion: Conversion): GraphNodeJson {
  if (depth + 1 > conversion.limit) throw new TooDeep();
  return {
    [GRAPH_TAG]: "node",
    elementId: value.elementId,
    labels: [...value.labels],
    properties: properties(value.properties, depth + 1, conversion),
  };
}

/** A relationship's depth is its properties', which `properties` checks. */
function relationship(value: Relationship, depth: number, conversion: Conversion): GraphRelationshipJson {
  return {
    [GRAPH_TAG]: "relationship",
    elementId: value.elementId,
    type: value.type,
    startNodeElementId: value.startNodeElementId,
    endNodeElementId: value.endNodeElementId,
    properties: properties(value.properties, depth + 1, conversion),
  };
}

/** `convertOne`, which converts each object once: a path holds the same object at every visit of a node. */
function eachOnce<Value extends object, Json>(convertOne: (value: Value) => Json): (value: Value) => Json {
  const converted = new Map<Value, Json>();
  return (value) => {
    const json = converted.get(value) ?? convertOne(value);
    converted.set(value, json);
    return json;
  };
}

/**
 * `depth` is the nesting level a container opened here would have: 1 for a top-level
 * list, map or graph value. `conversion.limit` is the bound, `Infinity` for `toJsonValue`.
 */
function convert(value: unknown, depth: number, conversion: Conversion): unknown {
  conversion.values += 1;
  if (value === null || value === undefined) return null;
  if (isInt(value)) return value.inSafeRange() ? value.toNumber() : value.toString();
  if (typeof value === "bigint") return bigint(value);
  if (typeof value === "number") return number(value);
  if (typeof value !== "object") return value;

  if (isDate(value) || isDateTime(value) || isLocalDateTime(value) || isLocalTime(value) || isTime(value)) {
    return value.toString();
  }
  if (isDuration(value)) return value.toString();
  if (isPoint(value)) {
    if (depth > conversion.limit) throw new TooDeep();
    const point: Record<string, unknown> = {
      srid: convert(value.srid, depth + 1, conversion),
      x: number(value.x),
      y: number(value.y),
    };
    if (value.z !== undefined) point.z = number(value.z);
    return point;
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    if (depth > conversion.limit) throw new TooDeep();
    conversion.values += byteArrayValues(value.byteLength) - 1;
    if (value instanceof Int8Array) return Array.from(value, (byte) => byte & 0xff);
    return Array.from(value as unknown as ArrayLike<number | bigint>, (item) =>
      typeof item === "bigint" ? bigint(item) : number(item),
    );
  }
  if (isNode(value)) return node(value, depth, conversion);
  if (isRelationship(value)) return relationship(value, depth, conversion);
  if (isPath(value)) {
    // The lists sit one level down and their members two; a node there checks the deepest level.
    const nodeOf = eachOnce((visited: Node) => node(visited, depth + 2, conversion));
    const relationshipOf = eachOnce((followed: Relationship) => relationship(followed, depth + 2, conversion));
    const path: GraphPathJson = {
      [GRAPH_TAG]: "path",
      nodes: [nodeOf(value.start), ...value.segments.map((s) => nodeOf(s.end))],
      relationships: value.segments.map((s) => relationshipOf(s.relationship)),
    };
    return path;
  }
  if (Array.isArray(value)) {
    if (depth > conversion.limit) throw new TooDeep();
    return value.map((item) => convert(item, depth + 1, conversion));
  }
  if (isPlainObject(value)) return properties(value, depth, conversion);
  // The driver's own text for a UUID, a Vector (whose backing array is not its value)
  // and an unbound relationship, which only appears inside a path the driver has already
  // resolved. 6.3.2 exports no vector predicate from neo4j-driver-lite, so the Vector is
  // recognised by its exported class.
  if (isUUID(value) || value instanceof Vector || isUnboundRelationship(value)) return value.toString();
  // The driver's UnsupportedType for a type newer than 6.3.2, or any other class.
  return String(value);
}

/** A driver value to its JSON-safe form (spec 3.4 table), recursively and without a bound. */
export function toJsonValue(value: unknown): unknown {
  return convert(value, 1, { limit: Number.POSITIVE_INFINITY, values: 0 });
}

export interface BoundedJsonCell {
  /** The converted value, or the string that replaced it. */
  readonly value: unknown;
  /** What `value` takes in its row, in UTF-8 bytes, as the host counts it. */
  readonly bytes: number;
  /** How many values it holds, counted as `MAX_ROW_VALUES` counts them. */
  readonly values: number;
  /** Present when the value was replaced: by its size, or by its depth. */
  readonly replaced?: Replaced;
}

/** A cell that a text stands for. */
function replacedCell(value: string, replaced: Replaced): BoundedJsonCell {
  return { value, bytes: value.length + 2, values: 1, replaced };
}

const TOO_DEEP = replacedCell("<value nested too deeply>", "depth");

/**
 * What the scan of a large record put in a cell's place (record-scan.ts), or undefined for a value of the server's. The
 * driver leaves a structure whose signature it does not know as it is, a class instance, which no map is.
 */
function withheldCell(value: unknown): BoundedJsonCell | undefined {
  if (typeof value !== "object" || value === null || isPlainObject(value)) return undefined;
  const { signature, fields } = value as { readonly signature?: unknown; readonly fields: readonly unknown[] };
  if (signature !== WITHHELD) return undefined;
  const [reason, size] = fields.map(Number);
  const replaced = WITHHELD_REASONS[reason!]!;
  return replaced === "depth" ? TOO_DEEP : replacedCell(`<value too large: more than ${size} bytes>`, replaced);
}

/** `cell` replaced by its size, since its row is too large for a page. */
export function cellWithheldForRow(cell: BoundedJsonCell): BoundedJsonCell {
  return replacedCell(`<value too large: ${cell.bytes} bytes>`, "row");
}

/** The brackets of a row of one cell. */
const ROW_BRACKETS = 2;

/** One top-level cell, converted and held to the cell bound (SR16). */
export function boundedJsonCell(value: unknown): BoundedJsonCell {
  const withheld = withheldCell(value);
  if (withheld !== undefined) return withheld;
  const conversion = { limit: MAX_CELL_DEPTH, values: 0 };
  let converted: unknown;
  try {
    converted = convert(value, 1, conversion);
  } catch (error) {
    if (error instanceof TooDeep) return TOO_DEEP;
    throw error;
  }
  const bytes = encodedRowBytesWithin([converted], MAX_ROW_BYTES + ROW_BRACKETS) - ROW_BRACKETS;
  if (bytes > MAX_ROW_BYTES) return replacedCell(`<value too large: more than ${MAX_ROW_BYTES} bytes>`, "size");
  if (bytes > MAX_CELL_JSON_BYTES) return replacedCell(`<value too large: ${bytes} bytes>`, "size");
  return { value: converted, bytes, values: conversion.values };
}
