/**
 * The form of each answer: what is taken of it, by name, and nothing else. An answer of another form is none of HBase.
 * Rows, columns, values and the names of regions come in base64.
 */
import { figureOf, isObject, type JsonObject, memberOf, numberOf } from "./answer";
import { notHBase } from "./errors";

function text(value: unknown): string {
  if (typeof value !== "string") throw notHBase();
  return value;
}

function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw notHBase();
  return value;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
function base64(value: unknown): string {
  const written = text(value);
  if (written.length % 4 !== 0 || !BASE64.test(written)) throw notHBase();
  return written;
}
const bytesOf = (value: unknown): Buffer => Buffer.from(base64(value), "base64");

/** The version of the REST server, or undefined for an answer that is none of it. */
export function restVersionIn(body: unknown): string | undefined {
  const [version, rest] = [memberOf(body, "Version"), memberOf(body, "REST")];
  return typeof version === "string" && typeof rest === "string" ? version : undefined;
}

const VERSION = /^\d{1,6}\.[\w.+-]{1,60}$/;
/** The version of the cluster behind the REST server. */
export function clusterVersionIn(body: unknown): string {
  const version = text(memberOf(body, "Version"));
  if (!VERSION.test(version)) throw notHBase();
  return version;
}

export const namespacesIn = (body: unknown): readonly string[] => list(memberOf(body, "Namespace")).map(text);

export const tablesIn = (body: unknown): readonly string[] =>
  list(memberOf(body, "table")).map((table) => text(memberOf(table, "name")));

/** The settings of a table's families, each with its name. */
export function familiesIn(body: unknown): readonly (JsonObject & { readonly name: string })[] {
  return list(memberOf(body, "ColumnSchema")).map((family) => {
    if (!isObject(family) || typeof memberOf(family, "name") !== "string") throw notHBase();
    return family as JsonObject & { readonly name: string };
  });
}

export interface Region {
  readonly id: number | string | undefined;
  readonly start: Buffer;
  readonly end: Buffer;
  readonly location: string;
}

export const regionsIn = (body: unknown): readonly Region[] =>
  list(memberOf(body, "Region")).map((region) => ({
    id: numberOf(memberOf(region, "id")),
    start: bytesOf(memberOf(region, "startKey")),
    end: bytesOf(memberOf(region, "endKey")),
    location: text(memberOf(region, "location")),
  }));

/** One cell of a table. */
export interface Cell {
  readonly row: Buffer;
  readonly family: Buffer;
  readonly qualifier: Buffer;
  /** The number, or its digits where a double does not hold them. */
  readonly timestamp: number | string;
  /** Its base64. */
  readonly value: string;
}

const COLON = 0x3a;

/** The cells of a scan, in the order of the answer, of which there are at most `most`. */
export function cellsIn(body: unknown, most: number): readonly Cell[] {
  const cells: Cell[] = [];
  for (const batch of list(memberOf(body, "Row"))) {
    const row = bytesOf(memberOf(batch, "key"));
    for (const cell of list(memberOf(batch, "Cell"))) {
      const column = bytesOf(memberOf(cell, "column"));
      const colon = column.indexOf(COLON);
      const value = base64(memberOf(cell, "$"));
      const timestamp = numberOf(memberOf(cell, "timestamp"));
      if (colon === -1 || timestamp === undefined || cells.length === most) throw notHBase();
      cells.push({
        row,
        family: column.subarray(0, colon),
        qualifier: column.subarray(colon + 1),
        timestamp,
        value,
      });
    }
  }
  return cells;
}

/** What one live server says of a region. */
export interface RegionLoad {
  /** `[<namespace>:]<table>,<start row>,<id>` with what HBase puts behind it. */
  readonly name: Buffer;
  readonly storeFileMib: number;
  readonly memStoreMib: number;
}

export interface ClusterStatus {
  readonly live: number;
  readonly dead: number;
  readonly regions: number | undefined;
  readonly requests: number | undefined;
  readonly averageLoad: number | undefined;
  readonly loads: readonly RegionLoad[];
}

/** A figure of the answer where it states one that is a number and not below zero. */
function figure(value: unknown): number | undefined {
  const number = figureOf(value);
  return number !== undefined && Number.isFinite(number) && number >= 0 ? number : undefined;
}

export function statusIn(body: unknown): ClusterStatus {
  const live = list(memberOf(body, "LiveNodes"));
  return {
    live: live.length,
    dead: list(memberOf(body, "DeadNodes")).length,
    regions: figure(memberOf(body, "regions")),
    requests: figure(memberOf(body, "requests")),
    averageLoad: figure(memberOf(body, "averageLoad")),
    loads: live.flatMap((node) =>
      list(memberOf(node, "Region")).map((region) => ({
        name: bytesOf(memberOf(region, "name")),
        storeFileMib: figure(memberOf(region, "storefileSizeMB")) ?? 0,
        memStoreMib: figure(memberOf(region, "memStoreSizeMB")) ?? 0,
      })),
    ),
  };
}
