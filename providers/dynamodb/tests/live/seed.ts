/**
 * What the live check fills a server with: a table with keys and both kinds of index, one with a value of every type,
 * one of large items, one of many, and enough empty ones that a list takes a second request of DynamoDB Local. On
 * ScyllaDB also two roles, one that may read one table and one that may read none.
 */
import type { SigV4Credentials } from "@libredb/provider-sdk/net";
import { must } from "./api";
import { cql, makeRole, type Server } from "./stack";

export const ORDERS = "shop.Orders-2026";
const EMPTY_TABLES = { local: 100, scylla: 10 };

export interface Seeded {
  readonly orders: string;
  readonly tables: number;
  readonly manyItems: number;
  readonly bigItems: number;
  /** The keys of the roles beside the administrator, on ScyllaDB alone. */
  readonly roles: Readonly<Record<string, SigV4Credentials>>;
}

const attribute = (AttributeName: string, AttributeType = "S") => ({ AttributeName, AttributeType });
const key = (hash: string, range?: string) => [
  { AttributeName: hash, KeyType: "HASH" },
  ...(range === undefined ? [] : [{ AttributeName: range, KeyType: "RANGE" }]),
];

const EVERY_TYPE = {
  id: { S: "all" },
  s: { S: 'é \u0001 "q" \u{1f600}' },
  empty: { S: "" },
  n38: { N: "12345678901234567890123456789012345678" },
  dec: { N: "0.12345678901234567890123456789012345678" },
  tiny: { N: "1E-130" },
  huge: { N: "9.9999999999999999999999999999999999999E+125" },
  neg: { N: "-1.50" },
  unsafe: { N: "9007199254740993" },
  b: { B: "AAEC/w==" },
  yes: { BOOL: true },
  nul: { NULL: true },
  m: { M: { a: { N: "1" }, n: { N: "9007199254740993" }, deep: { M: { x: { L: [{ S: "y" }, { B: "AQ==" }] } } } } },
  l: { L: [{ N: "1" }, { S: "two" }, { NULL: true }] },
  ss: { SS: ["b", "a"] },
  ns: { NS: ["3", "12345678901234567890123456789012345678"] },
  bs: { BS: ["AQ==", "Ag=="] },
  "a.b": { S: "dotted name" },
  'we ird"': { S: "quoted name" },
};

export async function seed(server: Server): Promise<Seeded> {
  const onDemand = { BillingMode: "PAY_PER_REQUEST" };
  await must(server, "CreateTable", {
    TableName: ORDERS,
    AttributeDefinitions: [
      attribute("customer"),
      attribute("orderNo", "N"),
      attribute("status"),
      attribute("placedAt"),
    ],
    KeySchema: key("customer", "orderNo"),
    GlobalSecondaryIndexes: [
      { IndexName: "byStatus", KeySchema: key("status", "placedAt"), Projection: { ProjectionType: "KEYS_ONLY" } },
    ],
    LocalSecondaryIndexes: [
      { IndexName: "byDate", KeySchema: key("customer", "placedAt"), Projection: { ProjectionType: "ALL" } },
    ],
    ...onDemand,
  });
  const simple = async (TableName: string, type = "S") => {
    await must(server, "CreateTable", {
      TableName,
      AttributeDefinitions: [attribute("id", type)],
      KeySchema: key("id"),
      ...onDemand,
    });
  };
  await simple("types");
  await simple("big", "N");
  await simple("bin_key", "B");
  await must(server, "CreateTable", {
    TableName: "many",
    AttributeDefinitions: [attribute("p"), attribute("s", "N")],
    KeySchema: key("p", "s"),
    ...onDemand,
  });
  for (let table = 0; table < EMPTY_TABLES[server.name]; table += 1) {
    // oxlint-disable-next-line no-await-in-loop -- a server makes one table at a time.
    await simple(`t_${String(table).padStart(4, "0")}`);
  }

  const put = (TableName: string, Item: object) => must(server, "PutItem", { TableName, Item });
  /* oxlint-disable no-await-in-loop -- the items are written one after another, so a failure names its own. */
  for (let at = 0; at < 40; at += 1) {
    const orderNo = (at % 10) + 1;
    await put(ORDERS, {
      customer: { S: `c${Math.floor(at / 10)}` },
      orderNo: { N: String(orderNo) },
      status: { S: ["open", "paid", "sent"][at % 3] },
      placedAt: { S: `2026-12-${String(orderNo).padStart(2, "0")}T10:00:00Z` },
      total: { N: `${orderNo * 10}.50` },
      ...(orderNo % 2 === 1 ? { note: { S: "it's ok" } } : {}),
      lines: { L: [{ M: { sku: { S: "A1" }, qty: { N: "2" } } }] },
    });
  }
  await put("types", EVERY_TYPE);
  await put("types", { id: { S: "sparse" }, other: { N: "1" }, s: { N: "5" } });
  await put("bin_key", { id: { B: "AAEC/w==" }, v: { S: "x" } });
  const bigItems = 60;
  for (let id = 0; id < bigItems; id += 1) {
    await put("big", { id: { N: String(id) }, pad: { S: "x".repeat(100_000) } });
  }
  const manyItems = 3_000;
  for (let from = 0; from < manyItems; from += 25) {
    const many = Array.from({ length: 25 }, (_, at) => ({
      PutRequest: { Item: { p: { S: `p${(from / 25) % 5}` }, s: { N: String(from + at) }, v: { S: `value ${at}` } } },
    }));
    await must(server, "BatchWriteItem", { RequestItems: { many } });
  }
  /* oxlint-enable no-await-in-loop */
  await must(server, "UpdateTimeToLive", {
    TableName: ORDERS,
    TimeToLiveSpecification: { Enabled: true, AttributeName: "expiresAt" },
  });

  const roles: Record<string, SigV4Credentials> = {};
  if (server.name === "scylla") {
    roles.reader = makeRole("reader");
    roles.nobody = makeRole("nobody");
    cql('GRANT SELECT ON KEYSPACE "alternator_types" TO reader');
  }
  return { orders: ORDERS, tables: 5 + EMPTY_TABLES[server.name], manyItems, bigItems, roles };
}
