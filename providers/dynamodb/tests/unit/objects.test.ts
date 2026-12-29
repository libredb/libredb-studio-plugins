/** The tree's lists and descriptions: what each asks for, and what an answer that lacks something becomes. */
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/client";
import { countTables, describeAll, describeOne, each, listTables, tableOf } from "../../src/objects";
import { refused, scripted } from "../helpers/scripted";

const key = (AttributeName: string, KeyType = "HASH") => ({ AttributeName, KeyType });
const typed = (AttributeName: string, AttributeType = "S") => ({ AttributeName, AttributeType });
const ORDERS = {
  TableName: "Orders",
  // The range key first, as nothing in the answer promises an order.
  KeySchema: [key("orderNo", "RANGE"), key("customer")],
  AttributeDefinitions: [typed("status"), typed("placedAt"), typed("orderNo", "N"), typed("customer")],
  GlobalSecondaryIndexes: [{ IndexName: "byStatus", KeySchema: [key("status"), key("placedAt", "RANGE")] }],
  LocalSecondaryIndexes: [{ IndexName: "byDate", KeySchema: [key("customer"), key("placedAt", "RANGE")] }],
};

const NOT_DYNAMODB = {
  kind: "connection",
  message: "The answer is not one of the DynamoDB API. Check Host and Port.",
};

/** `names` as the API pages them, unsorted, `size` for each request. */
const listing =
  (names: readonly string[], size = 100) =>
  (body: JsonObject) => {
    const from =
      body.ExclusiveStartTableName === undefined ? 0 : names.indexOf(String(body.ExclusiveStartTableName)) + 1;
    const page = names.slice(from, from + size);
    const more = from + size < names.length;
    return { TableNames: page, ...(more ? { LastEvaluatedTableName: page.at(-1) } : {}) };
  };

describe("the list", () => {
  test("is read to its end and sorted by code point", async () => {
    const { send, requests } = scripted({ ListTables: listing(["b", "a.b", "B", "a", "c"], 2) });
    expect(await listTables(send)).toEqual(["B", "a", "a.b", "b", "c"]);
    expect(requests.map(({ body, continues }) => [body, continues])).toEqual([
      [{ Limit: 100 }, false],
      [{ Limit: 100, ExclusiveStartTableName: "a.b" }, true],
      [{ Limit: 100, ExclusiveStartTableName: "a" }, true],
    ]);
  });

  test("a page without a name ends it", async () => {
    const { send } = scripted({ ListTables: { TableNames: [], LastEvaluatedTableName: "a" } });
    expect(await listTables(send)).toEqual([]);
  });

  test("more than 10,000 tables are refused, and as many are listed", async () => {
    const names = Array.from({ length: 10_001 }, (_, at) => `t${at}`);
    await expect(listTables(scripted({ ListTables: listing(names) }).send)).rejects.toMatchObject({
      kind: "query",
      message: "This account has more than 10,000 tables here, more than the tree lists.",
    });
    expect(await listTables(scripted({ ListTables: listing(names.slice(1)) }).send)).toHaveLength(10_000);
  });

  test("a name longer than the API allows is refused, and the longest one is listed", async () => {
    const [longest, longer] = ["n".repeat(255), "n".repeat(256)];
    expect(await listTables(scripted({ ListTables: listing([longest]) }).send)).toEqual([longest]);
    await expect(listTables(scripted({ ListTables: listing(["a", longer]) }).send)).rejects.toMatchObject({
      kind: "query",
      message: "The server listed a table whose name is longer than 255 characters, the most the API allows.",
    });
  });

  test.each([{}, { TableNames: "a" }, { TableNames: [1] }])(
    "an answer of another form is not DynamoDB's: %j",
    async (body) => {
      await expect(listTables(scripted({ ListTables: body }).send)).rejects.toMatchObject({ kind: "connection" });
    },
  );
});

test("a count is the list's, or the sentence of a refused permission", async () => {
  expect(await countTables(scripted({ ListTables: listing(["a", "b"]) }).send)).toEqual({ table: { count: 2 } });
  const denied = scripted({ ListTables: refused("AccessDeniedException", "ListTables", "no") });
  expect(await countTables(denied.send)).toEqual({
    table: { unavailable: "The server refused ListTables for this key: no" },
  });
  const failing = scripted({ ListTables: refused("InternalServerError", "ListTables") });
  await expect(countTables(failing.send)).rejects.toMatchObject({ kind: "database" });
});

describe("a description", () => {
  const items = [
    { customer: { S: "a" }, orderNo: { N: "1" }, total: { N: "1" }, B: { S: "" } },
    { customer: { S: "a" }, orderNo: { N: "2" }, total: { S: "x" }, "a.b": { NULL: true } },
  ];

  test("is the keys, then the other declared and the sampled attributes, with every index", async () => {
    const { send, requests } = scripted({ DescribeTable: { Table: ORDERS }, Scan: { Items: items } });
    expect(await describeOne(send, ["Orders"])).toEqual({
      path: ["Orders"],
      columns: [
        { name: "customer", type: "S", nullable: false, isPrimary: true },
        { name: "orderNo", type: "N", nullable: false, isPrimary: true },
        { name: "B", type: "S", nullable: true, isPrimary: false, provenance: "sampled" },
        { name: "a.b", type: "NULL", nullable: true, isPrimary: false, provenance: "sampled" },
        { name: "placedAt", type: "S", nullable: true, isPrimary: false },
        { name: "status", type: "S", nullable: true, isPrimary: false },
        { name: "total", type: "N | S", nullable: true, isPrimary: false, provenance: "sampled" },
      ],
      indexes: [
        { name: "byStatus", columns: ["status", "placedAt"], unique: false },
        { name: "byDate", columns: ["customer", "placedAt"], unique: false },
      ],
      foreignKeys: [],
    });
    expect(requests.map(({ operation, body }) => [operation, body])).toEqual([
      ["DescribeTable", { TableName: "Orders" }],
      ["Scan", { TableName: "Orders", Limit: 20 }],
    ]);
  });

  test("without the right to read the table is its declared attributes, and any other failure is thrown", async () => {
    const denied = scripted({ DescribeTable: { Table: ORDERS }, Scan: refused("AccessDeniedException") });
    const { columns } = await describeOne(denied.send, ["Orders"]);
    expect(columns.map(({ name }) => name)).toEqual(["customer", "orderNo", "placedAt", "status"]);
    const throttled = scripted({ DescribeTable: { Table: ORDERS }, Scan: refused("ThrottlingException") });
    await expect(describeOne(throttled.send, ["Orders"])).rejects.toMatchObject({ kind: "database" });
  });

  test("an answer without a table is not DynamoDB's", async () => {
    for (const body of [{}, { Table: null }, { Table: [] }]) {
      await expect(describeOne(scripted({ DescribeTable: body, Scan: {} }).send, ["t"])).rejects.toMatchObject({
        kind: "connection",
      });
    }
  });

  test.each([
    ["a key", { KeySchema: [null] }],
    ["a declared attribute", { AttributeDefinitions: [null] }],
    ["an index", { GlobalSecondaryIndexes: [null] }],
    ["an index's key", { LocalSecondaryIndexes: [{ IndexName: "i", KeySchema: ["customer"] }] }],
  ])("with %s that is no object is not DynamoDB's", async (_, part) => {
    const { send } = scripted({ DescribeTable: { Table: { ...ORDERS, ...part } }, Scan: {} });
    await expect(describeOne(send, ["Orders"])).rejects.toMatchObject(NOT_DYNAMODB);
  });

  test.each([null, 1, "a", [1]])("with a sampled attribute that has no type is not DynamoDB's: %j", async (value) => {
    const { send } = scripted({ DescribeTable: { Table: ORDERS }, Scan: { Items: [{ total: value }] } });
    await expect(describeOne(send, ["Orders"])).rejects.toMatchObject(NOT_DYNAMODB);
  });

  test("a path is one name", () => {
    expect(tableOf(["a.b"])).toBe("a.b");
    for (const path of [[], ["a", "b"]]) expect(() => tableOf(path)).toThrow("by its name alone");
  });
});

describe("every description", () => {
  test("samples nothing, leaves out a table that is gone, and says where it stopped", async () => {
    const { send, requests } = scripted({
      ListTables: listing(["c", "b", "a"]),
      DescribeTable: ({ TableName }) =>
        TableName === "a" ? refused("ResourceNotFoundException", "DescribeTable") : { Table: ORDERS },
    });
    const all = await describeAll(send);
    expect(all.details.map(({ path }) => path)).toEqual([["b"], ["c"]]);
    expect(all.truncated).toBeUndefined();
    expect(requests.map(({ operation }) => operation)).not.toContain("Scan");
    expect(await describeAll(send, 2)).toMatchObject({
      details: [{ path: ["b"] }],
      truncated: { limit: 2, reason: "The first 2 tables by name are described." },
    });
  });

  test("leaves out a table the key may not describe, and is refused only where every one is", async () => {
    const denied = refused("AccessDeniedException", "DescribeTable", "not yours");
    const some = scripted({
      ListTables: listing(["theirs", "mine"]),
      DescribeTable: ({ TableName }) => (TableName === "mine" ? { Table: ORDERS } : denied),
    });
    expect((await describeAll(some.send)).details.map(({ path }) => path)).toEqual([["mine"]]);
    const none = scripted({ ListTables: listing(["a", "b"]), DescribeTable: denied });
    await expect(describeAll(none.send)).rejects.toMatchObject({
      kind: "permission",
      message: "The server refused DescribeTable for this key: not yours",
    });
    expect(await describeAll(scripted({ ListTables: listing([]) }).send)).toEqual({ details: [] });
  });

  test("another failure is thrown", async () => {
    const { send } = scripted({ ListTables: listing(["a"]), DescribeTable: refused("ValidationException") });
    await expect(describeAll(send)).rejects.toMatchObject({ kind: "query" });
  });
});

test("work over many items is done four at a time, in their order, and not begun after a failure", async () => {
  let [running, most, begun] = [0, 0, 0];
  const work = (fails: number) => async (item: number) => {
    begun += 1;
    running += 1;
    most = Math.max(most, running);
    await Bun.sleep(1);
    running -= 1;
    if (item === fails) throw new Error("failed");
    return item * 2;
  };
  const items = Array.from({ length: 30 }, (_, at) => at);
  expect(await each(items, work(-1))).toEqual(items.map((item) => item * 2));
  expect(most).toBe(4);
  begun = 0;
  await expect(each(items, work(2))).rejects.toThrow("failed");
  await Bun.sleep(30);
  expect(begun).toBeLessThan(9);
});
