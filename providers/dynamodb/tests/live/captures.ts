/**
 * Writes the fixtures the package's tests replay: a server's answers to requests as the package sends them, and its
 * refusals, each with its request and status, as the server sent them. Nothing is changed or added but the spelling of a
 * character past U+FFFF, which is written as its escape.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask } from "./api";
import { ORDERS, type Seeded } from "./seed";
import { type Server, tested } from "./stack";

const BILLED = { ReturnConsumedCapacity: "TOTAL" };
const KEY = { customer: { S: "c1" }, orderNo: { N: "1" } };
const WRITTEN = { id: { S: "written" } };

/** Each captured request, in the order it is sent: the writes undo themselves. */
const REQUESTS: readonly (readonly [string, object])[] = [
  ["ListTables", { Limit: 1 }],
  ["ListTables", { Limit: 100 }],
  ["DescribeLimits", {}],
  ["DescribeTable", { TableName: ORDERS }],
  ["DescribeTimeToLive", { TableName: ORDERS }],
  ["Scan", { TableName: ORDERS, Limit: 20 }],
  ["Scan", { TableName: "types", ...BILLED, Limit: 501 }],
  [
    "Query",
    {
      TableName: ORDERS,
      KeyConditionExpression: "customer = :c",
      ExpressionAttributeValues: { ":c": { S: "c1" } },
      ...BILLED,
      Limit: 501,
    },
  ],
  ["Scan", { TableName: ORDERS, Select: "COUNT", ...BILLED }],
  ["GetItem", { TableName: ORDERS, Key: KEY, ...BILLED }],
  ["GetItem", { TableName: ORDERS, Key: { ...KEY, orderNo: { N: "99" } }, ...BILLED }],
  ["PutItem", { TableName: "types", Item: { ...WRITTEN, n: { N: "1" } }, ...BILLED }],
  [
    "UpdateItem",
    {
      TableName: "types",
      Key: WRITTEN,
      UpdateExpression: "SET n = :two",
      ExpressionAttributeValues: { ":two": { N: "2" } },
      ReturnValues: "ALL_NEW",
      ...BILLED,
    },
  ],
  ["DeleteItem", { TableName: "types", Key: WRITTEN, ReturnValues: "ALL_OLD", ...BILLED }],
  ["DeleteItem", { TableName: "types", Key: WRITTEN, ...BILLED }],
  ["ExecuteStatement", { Statement: `SELECT * FROM "${ORDERS}" WHERE customer = 'c1'`, ...BILLED, Limit: 501 }],
  ["ExecuteStatement", { Statement: "INSERT INTO types VALUE {'id': 'written'}", ...BILLED }],
  ["ExecuteStatement", { Statement: "DELETE FROM types WHERE id = 'written' RETURNING ALL OLD *", ...BILLED }],
];

const PAGED = { TableName: ORDERS, ...BILLED };

/** Requests a server refuses, each by what is wrong with it. */
const REFUSED: readonly (readonly [string, string, object])[] = [
  ["no such table", "Scan", { TableName: "nope" }],
  ["no such table described", "DescribeTable", { TableName: "nope" }],
  ["a limit of the list past its bound", "ListTables", { Limit: 101 }],
  [
    "a key condition without the partition key",
    "Query",
    {
      TableName: ORDERS,
      KeyConditionExpression: "orderNo = :n",
      ExpressionAttributeValues: { ":n": { N: "1" } },
    },
  ],
  ["a syntax error in an expression", "Scan", { TableName: ORDERS, FilterExpression: "a ===" }],
  ["a value of the wrong type", "PutItem", { TableName: "types", Item: { id: { N: "1" } } }],
  ["39 digits", "PutItem", { TableName: "types", Item: { ...WRITTEN, n: { N: "1".repeat(39) } } }],
  [
    "a condition that does not hold",
    "PutItem",
    {
      TableName: "types",
      Item: { id: { S: "all" } },
      ConditionExpression: "attribute_not_exists(id)",
    },
  ],
  ["a start key of another form", "Scan", { TableName: ORDERS, ExclusiveStartKey: { customer: { S: "PLANTED" } } }],
  ["an unknown operation", "DescribeNothing", {}],
  ["a PartiQL syntax error", "ExecuteStatement", { Statement: "SELECT FROM" }],
  [
    "a PartiQL insert of an item that is there",
    "ExecuteStatement",
    {
      Statement: "INSERT INTO types VALUE {'id': 'all'}",
    },
  ],
  ["a PartiQL token of another form", "ExecuteStatement", { Statement: "SELECT * FROM types", NextToken: "PLANTED" }],
];

/** The JSON with each character past U+FFFF as its escape, which the parse reads as the same text. */
const escaped = (json: string): string =>
  json.replace(/[\u{10000}-\u{10ffff}]/gu, (character) =>
    [0, 1].map((at) => `\\u${character.charCodeAt(at).toString(16)}`).join(""),
  );

export async function capture(server: Server, { roles }: Seeded): Promise<void> {
  const answers: object[] = [];
  for (const [operation, body] of REQUESTS) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order of the file.
    answers.push({ operation, request: body, ...(await ask(server, operation, body)) });
  }
  const first = await ask(server, "Scan", { ...PAGED, Limit: 11 });
  const second = { ...PAGED, ExclusiveStartKey: first.body.LastEvaluatedKey };
  answers.push({ operation: "Scan", request: { ...PAGED, Limit: 11 }, ...first });
  answers.push({ operation: "Scan", request: second, ...(await ask(server, "Scan", second)) });
  if (server.name === "local") {
    // Its tables take a second request.
    const listed = await ask(server, "ListTables", { Limit: 100 });
    const rest = { Limit: 100, ExclusiveStartTableName: listed.body.LastEvaluatedTableName };
    answers.push({ operation: "ListTables", request: rest, ...(await ask(server, "ListTables", rest)) });
  }

  const refusals: Record<string, object> = {};
  const refuse = async (what: string, as: Server, operation: string, request: object) => {
    const { status, body } = await ask(as, operation, request);
    if (status === 200) throw new Error(`${server.name} did not refuse ${what}`);
    refusals[what] = { operation, request, status, body };
  };
  for (const [what, operation, request] of REFUSED) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await refuse(what, server, operation, request);
  }
  if (server.name === "scylla") {
    const as = (keys: Server["keys"]): Server => ({ ...server, keys });
    const wrong = as({ ...server.keys, secretAccessKey: "wrong-secret" });
    await refuse("a wrong secret", wrong, "ListTables", { Limit: 1 });
    const unknown = as({ accessKeyId: "unknown-role", secretAccessKey: "wrong-secret" });
    await refuse("an unknown key", unknown, "ListTables", { Limit: 1 });
    await refuse("a role without the right to read", as(roles.nobody!), "Scan", { TableName: "types" });
    const write = { TableName: "types", Item: WRITTEN };
    await refuse("a role without the right to write", as(roles.reader!), "PutItem", write);
  }

  const { version } = tested(server.name);
  const product = server.name === "local" ? "dynamodb-local" : "scylla";
  const directory = join(import.meta.dir, "..", "fixtures", `${product}-${version}`);
  mkdirSync(directory, { recursive: true });
  const write = (name: string, content: object) =>
    writeFileSync(join(directory, name), `${escaped(JSON.stringify(content, null, 2))}\n`);
  write("answers.json", answers);
  write("refusals.json", refusals);
}
