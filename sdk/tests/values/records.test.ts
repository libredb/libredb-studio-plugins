/**
 * An object made of a database's own keys is the one `Object.fromEntries` makes, and takes no more memory than a parsed
 * one, whatever its keys are (sdk/src/values/records.ts).
 *
 * What it takes is proven in a Node child with a bounded heap (tests/helpers/node-child.ts), which the same objects made
 * key by key do not fit.
 */
import type { checkFunctionAnswer } from "@libredb/provider-sdk/calls";
import { keyRowsByPosition, uniquelyKeyedRows, UNNAMED_FIELD } from "@libredb/provider-sdk/rows";
import { compactRecord, decodeValue, encodeValue } from "@libredb/provider-sdk/values";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { boundedChild } from "../helpers/node-child";

/** The keys of an object with the kind of each, and its values, in the order they are read. */
const shape = (record: object) => Object.entries(Object.getOwnPropertyDescriptors(record));

describe("compactRecord", () => {
  test.each([
    { of: "nothing", entries: [] },
    {
      of: "names",
      entries: [
        ["b", 1],
        ["a", 2],
      ],
    },
    {
      of: "a number, which stands before the names",
      entries: [
        ["b", 1],
        ["1000", 2],
        ["7", 3],
        ["a", 4],
      ],
    },
    {
      of: "a key that only begins as a number",
      entries: [
        ["1st", 1],
        ["01", 2],
        ["1.5", 3],
        ["4294967295", 4],
      ],
    },
    {
      of: "a key that repeats, the last of which stands",
      entries: [
        ["12", 1],
        ["a", 2],
        ["12", 3],
        ["a", 4],
      ],
    },
    { of: "__proto__", entries: [["__proto__", { x: 1 }]] },
    {
      of: "__proto__ beside a number",
      entries: [
        ["5", 1],
        ["__proto__", { x: 1 }],
      ],
    },
    {
      of: "keys that JSON escapes",
      entries: [
        ['1"\\\n\u2028', 1],
        ["", 2],
        ["\ud800", 3],
        ["1\udc00", 4],
      ],
    },
    {
      of: "values of every kind",
      entries: [
        ["1", undefined],
        ["2", null],
        ["3", BigInt(1)],
        ["4", [1]],
        ["5", new Date(0)],
      ],
    },
  ] as { of: string; entries: [string, unknown][] }[])("of $of is what Object.fromEntries makes", ({ entries }) => {
    const record = compactRecord(entries);
    const expected = Object.fromEntries(entries);
    expect(shape(record)).toEqual(shape(expected));
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    for (const [key, value] of Object.entries(expected)) expect(Object.is(record[key], value)).toBe(true);
  });
});

/** The old space the child may use: 95,000 parsed objects of one key take 20 MB. */
const HEAP_LIMIT_MIB = 96;

interface ChildDeps {
  readonly compactRecord: typeof compactRecord;
  readonly encodeValue: typeof encodeValue;
  readonly decodeValue: typeof decodeValue;
  readonly keyRowsByPosition: typeof keyRowsByPosition;
  readonly uniquelyKeyedRows: typeof uniquelyKeyedRows;
  readonly checkFunctionAnswer: typeof checkFunctionAnswer;
}

/** Runs in the child, from its text: `way` makes many objects with a number for a key, all of them held. */
function runCase(deps: ChildDeps, way: string): { readonly objects: number; readonly last: unknown } {
  const refused = (message: string) => new Error(message);
  const many = (count: number, ...keys: string[]) =>
    Array.from({ length: count }, () => deps.compactRecord(keys.map((key) => [key, 1])));
  const ways: Record<string, () => readonly unknown[]> = {
    "compactRecord of 0": () => many(900_000, "0"),
    "compactRecord of a name and 999": () => many(95_000, "a", "999"),
    encodeValue: () => deps.encodeValue(JSON.parse(`[${'{"1000":1},'.repeat(94_999)}{"1000":1}]`)) as unknown[],
    decodeValue: () => deps.decodeValue(JSON.parse(`[${'{"1000":1},'.repeat(94_999)}{"1000":1}]`)) as unknown[],
    keyRowsByPosition: () =>
      deps.keyRowsByPosition(
        ["1000"],
        Array.from({ length: 95_000 }, () => [1]),
        refused,
      ),
    uniquelyKeyedRows: () => {
      const rows = JSON.parse(`[${'{"1000":1,"":2},'.repeat(94_999)}{"1000":1,"":2}]`) as Record<string, unknown>[];
      return deps.uniquelyKeyedRows(["1000", ""], rows).rows;
    },
    "a drawn plan": () => {
      const raw = JSON.parse(`[${'{"1000":1},'.repeat(94_999)}{"1000":1}]`) as unknown[];
      const root = { label: "step", children: [] };
      const checked = deps.checkFunctionAnswer("/editor/plan/render", { root, raw }, []);
      return checked.kind === "read" ? (checked.answer!.raw as unknown[]) : [checked.refusal];
    },
  };
  const objects = ways[way]!();
  return { objects: objects.length, last: objects.at(-1) };
}

const src = path.join(import.meta.dir, "..", "..", "src");
const child = boundedChild({
  label: "records",
  imports: [
    { from: path.join(src, "values", "index.ts"), names: ["compactRecord", "encodeValue", "decodeValue"] },
    { from: path.join(src, "rows", "index.ts"), names: ["keyRowsByPosition", "uniquelyKeyedRows"] },
    { from: path.join(src, "calls", "index.ts"), names: ["checkFunctionAnswer"] },
  ],
  runCase,
  heapLimitMiB: HEAP_LIMIT_MIB,
  timeoutMs: 20_000,
});

beforeAll(() => child.build(), 60_000);

afterAll(() => {
  child.remove();
});

describe(`many objects with a number for a key, in a Node child under --max-old-space-size=${HEAP_LIMIT_MIB}`, () => {
  test.each([
    { way: "compactRecord of 0", last: { "0": 1 }, objects: 900_000 },
    { way: "compactRecord of a name and 999", last: { a: 1, "999": 1 } },
    { way: "encodeValue", last: { "1000": 1 } },
    { way: "decodeValue", last: { "1000": 1 } },
    { way: "keyRowsByPosition", last: { "1000": 1 } },
    { way: "uniquelyKeyedRows", last: { "1000": 1, [UNNAMED_FIELD]: 2 } },
    { way: "a drawn plan", last: { "1000": 1 } },
  ])(
    "are made by $way",
    async ({ way, last, objects = 95_000 }) => {
      expect(await child.run<unknown>(way)).toEqual({ objects, last });
    },
    30_000,
  );
});
