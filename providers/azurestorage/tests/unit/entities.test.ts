/** Entities as rows, captured of the emulator and as Microsoft documents their types. */
import { describe, expect, test } from "bun:test";
import type { AzureRequest } from "../../src/requests";
import { createColumns } from "../../src/columns";
import { askEntities, cellsOfEntity, SYSTEM_PROPERTIES } from "../../src/entities";
import { CAPTURES } from "../helpers/captures";

const cell = (value: unknown, type?: string, name = "a") =>
  cellsOfEntity(type === undefined ? { [name]: value } : { [`${name}@odata.type`]: type, [name]: value }).get(name);

const answering =
  (text: string, headers: Readonly<Record<string, string>> = {}) =>
  async () => ({
    headers: new Map(Object.entries(headers)),
    headersCut: false,
    bytes: Buffer.alloc(0),
    text,
  });

describe("a value", () => {
  test.each([
    ["x", undefined, { value: "x", type: "string" }],
    [1.5, undefined, { value: 1.5, type: "number" }],
    [true, undefined, { value: true, type: "boolean" }],
    ["9007199254740991", "Edm.Int64", { value: 9_007_199_254_740_991, type: "int64" }],
    ["9007199254740992", "Edm.Int64", { value: "9007199254740992", type: "int64" }],
    ["-9223372036854775808", "Edm.Int64", { value: "-9223372036854775808", type: "int64" }],
    ["NaN", "Edm.Double", { value: "NaN", type: "number" }],
    ["2026-12-31T23:59:59.1234567Z", "Edm.DateTime", { value: "2026-12-31T23:59:59.1234567Z", type: "datetime" }],
    [
      "c9da6455-213d-42c9-9a79-3e9149a57833",
      "Edm.Guid",
      { value: "c9da6455-213d-42c9-9a79-3e9149a57833", type: "guid" },
    ],
    ["AAEC/w==", "Edm.Binary", { value: "AAEC/w==", type: "binary" }],
    ["x", "Edm.Geography", { value: "x", type: "geography" }],
    [null, undefined, { value: null, type: undefined }],
  ])("%j of type %s", (value, type, expected) => {
    expect(cell(value, type)).toEqual(expected);
  });

  test("a time the service wrote itself has no type beside it", () => {
    expect(cell("2027-01-01T00:00:00Z", undefined, "Timestamp")?.type).toBe("datetime");
  });
});

test("what the service writes beside the properties is none of them, and a property may begin with its sign", () => {
  const entity = { "odata.etag": "W/1", "a@odata.type": "Edm.Int64", a: "1", "@x": "at" };
  expect([...cellsOfEntity(entity).keys()]).toEqual(["a", "@x"]);
});

test("a property may have a name every object knows", () => {
  const entity = JSON.parse('{"__proto__": "p", "constructor": "c", "toString": "s", "hasOwnProperty": 1}');
  const columns = createColumns();
  expect(columns.add([cellsOfEntity(entity)]).map(({ name }) => name)).toEqual([
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
  ]);
  expect(columns.row(cellsOfEntity(entity))).toEqual(["p", "c", "s", 1]);
});

test("the captured entities stand under the keys, the time and then each property as it first appears", async () => {
  const { items } = await askEntities(answering(CAPTURES.entities.body as string), { table: "types", count: 1_000 });
  const columns = createColumns(SYSTEM_PROPERTIES);
  const cells = items.map(cellsOfEntity);
  const named = columns.add(cells);
  expect(named.slice(0, 5)).toEqual([
    { name: "PartitionKey", type: "string" },
    { name: "RowKey", type: "string" },
    { name: "Timestamp", type: "datetime" },
    { name: "s", type: "number | string" },
    { name: "b", type: "boolean" },
  ]);
  expect(named.slice(-2).map(({ name }) => name)).toEqual(["other", "@x"]);
  const [partition, row, , text] = columns.row(cells[1]!);
  expect([partition, row, text]).toEqual(["it's", "ü 日本 %", "odd keys"]);
  expect(Object.fromEntries([...cells[2]!].map(([name, { value }]) => [name, value]))).toMatchObject({
    i64: "9223372036854775807",
    i64s: 12,
    dw: 5,
    nan: "NaN",
    inf: "-Infinity",
    empty: "",
  });
});

describe("where a table goes on", () => {
  const next = async (headers: Readonly<Record<string, string>>) =>
    (await askEntities(answering('{"value":[]}', headers), { table: "orders", count: 1 })).next;

  test("is a partition and a row, or a partition alone", async () => {
    const partition = "x-ms-continuation-nextpartitionkey";
    const row = "x-ms-continuation-nextrowkey";
    expect(await next({ [partition]: "1!8!U21pdGg-", [row]: "1!4!QmVu" })).toEqual({
      partition: "1!8!U21pdGg-",
      row: "1!4!QmVu",
    });
    expect(await next({ [partition]: "1!8!U21pdGg-", [row]: "null" })).toEqual({
      partition: "1!8!U21pdGg-",
      row: undefined,
    });
    expect(await next({ [partition]: "null" })).toBeUndefined();
    expect(await next({ [partition]: "" })).toBeUndefined();
    expect(await next({})).toBeUndefined();
  });

  test("the request is the caller's with the time it may take", async () => {
    const sent: [AzureRequest, number | undefined][] = [];
    const asked = { table: "orders", count: 7, filter: "a eq 1", next: { partition: "p", row: "r" } } as const;
    await askEntities(
      async (request, withinMs) => {
        sent.push([request, withinMs]);
        return answering('{"value":[]}')();
      },
      asked,
      5,
    );
    expect(sent).toEqual([[{ row: "entities", ...asked }, 5]]);
  });
});

describe("columns", () => {
  const withNames = (count: number) =>
    new Map(Array.from({ length: count }, (_, at) => [`n${at}`, { value: at, type: "number" }]));

  test("are 1,000 at most", () => {
    expect(createColumns().add([withNames(1_000)])).toHaveLength(1_000);
    expect(() => createColumns().add([withNames(1_001)])).toThrow(
      "These entities have more than 1,000 different properties. Name the ones to read in select.",
    );
  });

  test("have no type where no row has a value", () => {
    expect(createColumns().add([new Map([["a", { value: null, type: undefined }]])])).toEqual([{ name: "a" }]);
  });
});
