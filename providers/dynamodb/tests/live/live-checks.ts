/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (dynamodb-live.ts writes it) with the bundle's path, the server's name, port and
 * keys and what it was filled with. For AWS it holds none of these: the keys are read from the caller's environment,
 * and only the checks that read run. It prints one line for each check, never a key or an item, and exits with 1 when
 * one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Keys {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

interface Input {
  readonly bundle: string;
  readonly server: "local" | "scylla" | "aws";
  readonly port: number;
  readonly keys: Keys;
  readonly orders: string;
  readonly tables: number;
  readonly manyItems: number;
  readonly bigItems: number;
  readonly roles: Readonly<Record<string, Keys>>;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.dynamodb;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for credentials in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 60_000,
  signal: AbortSignal.timeout(60_000),
  env: { get: () => undefined },
  socketEgress,
});

function connectionOf(keys: Keys): object {
  return { host: "127.0.0.1", port: input.port, user: keys.accessKeyId, password: keys.secretAccessKey };
}

async function open(connection: object, refuseWrites = false, rest: object = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "dynamodb",
    connectionId: "live",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites,
      managed: false,
      literalSeedFile: false,
    },
    ...rest,
  });
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
    passed += 1;
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    // What a server of the caller's own account said may name its tables, so it is not printed.
    console.log(`FAIL  ${name}: ${input.server === "aws" ? (error as Error).name : (error as Error).message}`);
  }
}

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer));
  return answer;
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));

interface Read {
  readonly rows: Record<string, unknown>[];
  readonly texts: string[];
  readonly warnings: string[];
}

/** Runs a text and takes its rows, at most `pulls` pulls of 1 MiB. */
async function read(
  handle: Loose,
  statement: string,
  page: object = { unlimited: true },
  { pulls = Number.POSITIVE_INFINITY, runId = undefined as string | undefined } = {},
): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, context());
  const [result] = answer.results;
  const names: string[] = result.columns.map((column: { name: string }) => column.name);
  const rows: Record<string, unknown>[] = [];
  const measure = (row: unknown[]) => row.reduce<number>((sum, cell) => sum + String(cell).length, 0);
  let end: Loose;
  try {
    for (let done = false, pull = 0; !done && pull < pulls; pull += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure });
      names.push(...(batch.newColumns ?? []).map((column: { name: string }) => column.name));
      for (const row of batch.rows) {
        rows.push(
          Object.fromEntries(names.map((name, at) => [name, row[at]]).filter(([, cell]) => cell !== undefined)),
        );
      }
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const warnings = [...answer.warnings, ...(end?.warnings ?? [])].map((each: { message: string }) => each.message);
  const texts = [...(result.jsonTexts ?? [])].map((each: { text: string }) => each.text);
  if (input.server !== "aws" || rows.length < 100) note([rows, warnings]);
  return { rows, texts, warnings };
}

const json = (operation: string, body: object) => JSON.stringify({ [operation]: body });
const source = async (handle: Loose, table: string) => {
  const document = note(await impl.objects.source(handle, { path: [table], kind: "table" }, context()));
  return document.parts.map((part: Loose) => part.text ?? part.unavailable) as string[];
};

/** What is asked of every server, AWS among them: nothing here writes. */
async function readChecks(handle: Loose): Promise<void> {
  let names: string[] = [];
  await check("the tree lists as many tables as it counts", async () => {
    const { counts } = await tree(handle, { action: "count", container: [] });
    const { objects } = await tree(handle, { action: "list", container: [], kind: "table" });
    names = objects.map((each: { name: string }) => each.name);
    equal(counts.table.count, names.length);
    must(new Set(names).size === names.length, "a table is listed twice");
    must(names.length > 0, "there is no table to read");
  });
  await check("a table's description leads with its partition key, and its source is the server's own", async () => {
    const [name = ""] = names;
    const { detail } = await tree(handle, { action: "describe", path: [name], kind: "table" });
    const [table = "", expiry = ""] = await source(handle, name);
    const described = JSON.parse(table);
    const hash = described.KeySchema.find((each: { KeyType: string }) => each.KeyType === "HASH").AttributeName;
    equal([detail.columns[0].name, detail.columns[0].isPrimary], [hash, true]);
    must(typeof JSON.parse(expiry).TimeToLiveStatus === "string", "the time to live has no status");
  });
  await check("a click's request and a generated query are taken by the server", async () => {
    const [name = ""] = names;
    const { detail } = await tree(handle, { action: "describe", path: [name], kind: "table" });
    const { rows } = await read(handle, functions.dynamodbTable([name]), { limit: 501, offset: 0 });
    must(rows.length <= 50, "a click read more than 50 items");
    await read(handle, functions.dynamodbSelect([name], detail.columns), { limit: 501, offset: 0 });
  });
  await check("health, both panels and the cautions answer", async () => {
    const health = note(await impl.health(handle, context()));
    equal(health.description, "Tables can be listed");
    const { overview } = note(await impl.monitoring.panel(handle, { panel: "overview" }, context()));
    equal(overview.metrics[0], { id: "tables", label: "Tables", value: names.length });
    must(input.server === "scylla" || overview.metrics.length === 5, "the account's limits are not there");
    const { tables } = note(await impl.monitoring.panel(handle, { panel: "tables" }, context()));
    equal(tables.length, Math.min(names.length, 100));
    equal(note(await impl.testConnection.check(handle, context())).cautions, []);
  });
}

function awsConnection(): object {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_REGION } = process.env;
  return {
    host: `dynamodb.${AWS_REGION}.amazonaws.com`,
    user: AWS_ACCESS_KEY_ID,
    password: AWS_SECRET_ACCESS_KEY,
    ...(AWS_SESSION_TOKEN === undefined ? {} : { sessionToken: AWS_SESSION_TOKEN }),
  };
}

const secrets: string[] = [];
if (input.server === "aws") {
  const { AWS_SECRET_ACCESS_KEY: secret, AWS_SESSION_TOKEN: token } = process.env;
  secrets.push(...[secret ?? "", token ?? ""].filter((each) => each !== ""));
} else {
  secrets.push(input.keys.secretAccessKey, ...Object.values(input.roles).map((keys) => keys.secretAccessKey));
}

let handle: Loose;
await check("the key opens the connection", async () => {
  handle =
    input.server === "aws"
      ? await open(awsConnection(), true, { tls: { mode: "verify-system" } })
      : await open(connectionOf(input.keys));
});
if (handle === undefined) process.exit(1);
await readChecks(handle);

/** The checks on a server this check filled. */
async function filledChecks(): Promise<void> {
  const { server, orders, keys, roles } = input;

  await check("every table is there, and the orders have their keys and indexes", async () => {
    const { counts } = await tree(handle, { action: "count", container: [] });
    equal(counts.table.count, input.tables);
    const { detail } = await tree(handle, { action: "describe", path: [orders], kind: "table" });
    equal(
      detail.columns.map(
        ({ name, type, provenance }: Loose) => `${name} ${type}${provenance === undefined ? "" : "?"}`,
      ),
      ["customer S", "orderNo N", "lines L?", "note S?", "placedAt S", "status S", "total N?"],
    );
    equal(detail.indexes, [
      { name: "byStatus", columns: ["status", "placedAt"], unique: false },
      { name: "byDate", columns: ["customer", "placedAt"], unique: false },
    ]);
    const all = await tree(handle, { action: "describeMany", container: [], kind: "table" });
    equal(all.details.length, input.tables);
  });

  await check("a generated query with its value written reads its partition", async () => {
    const text = functions.dynamodbSelect([orders], [{ name: "customer", type: "S" }]).replace('"value"', '"c1"');
    const { rows } = await read(handle, text);
    equal(rows.length, 10);
  });

  await check("a value of every type is the cell it should be", async () => {
    const { rows, texts } = await read(handle, json("GetItem", { TableName: "types", Key: { id: { S: "all" } } }));
    const [row = {}] = rows;
    equal(row.s, 'é \u0001 "q" \u{1f600}');
    equal([row.empty, row.yes, row.nul, row.neg], ["", true, null, -1.5]);
    equal([row.n38, row.unsafe], ["12345678901234567890123456789012345678", "9007199254740993"]);
    equal([...(row.b as Uint8Array)], [0, 1, 2, 255]);
    equal([row["a.b"], row['we ird"']], ["dotted name", "quoted name"]);
    equal(row.l, [1, "two", null]);
    equal((row.ss as string[]).toSorted(), ["a", "b"]);
    equal((row.m as Loose).deep, { x: ["y", "AQ=="] });
    equal(texts.length, 1);
    must(texts[0]?.includes("9007199254740993") === true, "the document's text lost its digits");
  });

  const reads: [string, string][] = [["Scan", json("Scan", { TableName: "many" })]];
  if (server === "local") reads.push(["SELECT", "SELECT * FROM many"]);
  for (const [name, statement] of reads) {
    // oxlint-disable-next-line no-await-in-loop -- one check after the other.
    await check(`${name}: every page as Studio asks for it, the last to the end, and no item twice`, async () => {
      const found = new Set<unknown>();
      let offset = 0;
      for (let more = true; more;) {
        // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
        const { rows } = await read(handle, statement, { limit: 501, offset });
        more = rows.length === 501;
        for (const row of rows.slice(0, 500)) found.add(row.s);
        offset += Math.min(rows.length, 500);
      }
      equal([offset, found.size], [input.manyItems, input.manyItems]);
    });
  }

  await check("a request is sent for the pull that needs it, and none after the close", async () => {
    const statement = json("Scan", { TableName: "big" });
    const one = await read(handle, statement, { limit: 501, offset: 0 }, { pulls: 1 });
    must(one.rows.length > 0 && one.rows.length < 15, `the first pull has ${one.rows.length} rows`);
    // ScyllaDB answers a small table in one page, whatever its size.
    must(one.warnings[0]?.startsWith("1 request evaluated ") === true, `the first pull: ${one.warnings[0]}`);
    const three = await read(handle, statement, { limit: 501, offset: 0 }, { pulls: 3 });
    const requests = server === "local" ? "2 requests evaluated " : "1 request evaluated ";
    must(three.warnings[0]?.startsWith(requests) === true, `three pulls: ${three.warnings[0]}`);
    const on = await read(handle, statement, { limit: 5, offset: three.rows.length }, { pulls: 1 });
    const ids = [...three.rows, ...on.rows].map((row) => row.id);
    must(new Set(ids).size === ids.length, "an item came twice");
    equal((await read(handle, statement)).rows.length, input.bigItems);
  });

  await check("a count adds up the whole table", async () => {
    const { rows } = await read(handle, json("Scan", { TableName: "big", Select: "COUNT" }));
    equal(rows, [{ Count: input.bigItems, ScannedCount: input.bigItems }]);
  });

  await check("a cancel ends its run, and the connection goes on", async () => {
    const running = read(handle, json("Scan", { TableName: "big" }), undefined, { runId: "live-run" });
    const ended = refusal(running);
    equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: true });
    must((await ended).startsWith("The request was cancelled."), await ended);
    equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: false });
    equal((await read(handle, functions.dynamodbTable(["types"]))).rows.length, 2);
  });

  const Key = { id: { S: "live" } };
  const there = async () => (await read(handle, json("GetItem", { TableName: "types", Key }))).rows;
  await check("each write changes its one item, and says what it was asked to", async () => {
    const accepted = [{ Result: "Accepted" }];
    equal(
      (await read(handle, json("PutItem", { TableName: "types", Item: { ...Key, n: { N: "1" } } }))).rows,
      accepted,
    );
    const update = {
      TableName: "types",
      Key,
      UpdateExpression: "SET n = n + :one",
      ExpressionAttributeValues: { ":one": { N: "1" } },
      ReturnValues: "UPDATED_NEW",
    };
    equal((await read(handle, json("UpdateItem", update))).rows, [{ n: 2 }]);
    const guarded = { TableName: "types", Item: Key, ConditionExpression: "attribute_not_exists(id)" };
    must(/condition/i.test(await refusal(read(handle, json("PutItem", guarded)))), "the condition did not refuse");
    const deleted = await read(handle, json("DeleteItem", { TableName: "types", Key, ReturnValues: "ALL_OLD" }));
    equal(deleted.rows.length, 1);
    equal((await read(handle, json("DeleteItem", { TableName: "types", Key }))).rows, accepted);
    equal(await there(), []);
  });

  await check("a number that is not written as a text is refused, and the item beside it stays", async () => {
    const at = (n: string) => ({ TableName: "types", Item: { ...Key, n: { N: n } } });
    await read(handle, json("PutItem", at("9007199254740993")));
    for (const text of [
      `{"DeleteItem": {"TableName": "types", "Key": {"id": {"S": "live"}}, "ExpressionAttributeValues": {":n": {"N": 9007199254740993}}}}`,
      `{"PutItem": {"TableName": "types", "Item": {"id": {"S": "live"}, "n": {"NS": [1, 2]}}}}`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a write names its own.
      const refused = await refusal(read(handle, text));
      must(refused.startsWith("A number inside a request is written as a text"), refused);
    }
    equal(await there(), [{ id: "live", n: "9007199254740993" }]);
    await read(handle, json("DeleteItem", { TableName: "types", Key }));
  });

  await check("two results are continued side by side", async () => {
    const statements = [
      json("Scan", { TableName: "many" }),
      json("Scan", { TableName: "many", Segment: 0, TotalSegments: 1 }),
    ];
    for (const statement of statements) await read(handle, statement, { limit: 11, offset: 0 });
    for (let offset = 10; offset < 60; offset += 10) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      equal((await read(handle, statements[0]!, { limit: 11, offset })).rows.length, 11);
    }
    equal((await read(handle, statements[1]!, { limit: 11, offset: 10 })).rows.length, 11);
  });

  const DELETE = "DELETE FROM types WHERE id = 'live'";
  const HIDDEN = [
    DELETE,
    `(${DELETE})`,
    `/* /* */ SELECT */ ${DELETE}`,
    `/* a /* b */ ${DELETE}`,
    `/* a /*/ ${DELETE}`,
    `-- a\r${DELETE}`,
    `-- a\u2028${DELETE}`,
    `-- a\u0085${DELETE}`,
    `-- a\v${DELETE}`,
    `\u00a0${DELETE}`,
    `;${DELETE}`,
    `SELECT id FROM types; ${DELETE}`,
    `SELECT id FROM types\n${DELETE}`,
    `SELECT * FROM (${DELETE})`,
    "FROM types WHERE id = 'live' REMOVE n",
    "FROM types WHERE id = 'live' SET n = 9",
    "UPDATE types SET n = 9 WHERE id = 'live'",
    "UPSERT INTO types VALUE {'id': 'live', 'n': 9}",
    json("DeleteItem", { TableName: "types", Key }),
    json("PutItem", { TableName: "types", Item: Key }),
    json("UpdateItem", { TableName: "types", Key, UpdateExpression: "REMOVE n" }),
  ];
  await check(`no text of ${HIDDEN.length} writes on a read-only connection`, async () => {
    const readOnly = await open(connectionOf(keys), true);
    await read(handle, json("PutItem", { TableName: "types", Item: { ...Key, n: { N: "1" } } }));
    for (const text of HIDDEN) {
      // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a write names its own.
      await refusal(read(readOnly, text));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal(await there(), [{ id: "live", n: 1 }]);
    }
    equal((await read(readOnly, functions.dynamodbTable(["types"]))).rows.length, 3);
    await read(handle, json("DeleteItem", { TableName: "types", Key }));
    await impl.close(readOnly, context());
  });

  if (server === "local") {
    await check("PartiQL inserts an item once, updates it and answers it as it is deleted", async () => {
      const insert = "INSERT INTO types VALUE {'id': 'live', 'n': 1}";
      equal((await read(handle, insert)).rows, [{ Result: "Accepted" }]);
      must(/duplicate/i.test(await refusal(read(handle, insert))), "a second insert was not refused as a duplicate");
      await read(handle, "UPDATE types SET n = 2 WHERE id = 'live'");
      equal((await read(handle, `${DELETE} RETURNING ALL OLD *`)).rows, [{ id: "live", n: 2 }]);
      equal(await there(), []);
    });
    await check("a table and its index are each quoted, and a name in upper-case letters needs no quotes", async () => {
      equal((await read(handle, `SELECT * FROM "${orders}"."byStatus"`)).rows.length > 0, true);
      const refused = await refusal(read(handle, "SELECT * FROM NoSuchTable"));
      must(/not found|non-existent/i.test(refused), refused);
    });
  } else {
    await check("PartiQL is refused with what to write in its place", async () => {
      const refused = await refusal(read(handle, "SELECT * FROM types"));
      must(refused.startsWith("This server does not run PartiQL. Write a JSON request, such as "), refused);
    });
    await check("a binary the server kept as it was written leaves its table readable", async () => {
      const spellings = ["AQ", "AR==", "A-_=", "!!", "AQ==\n"];
      const doc = { M: { list: { L: spellings.map((B) => ({ B })) }, set: { BS: spellings } } };
      await read(handle, json("PutItem", { TableName: "types", Item: { ...Key, doc, set: { BS: spellings } } }));
      const kept = [{ id: "live", doc: { list: spellings, set: spellings }, set: spellings }];
      const sorted = (rows: Loose[]) =>
        rows.map(({ id, doc: { list, set: inside }, set }) => ({
          id,
          doc: { list, set: inside.toSorted() },
          set: set.toSorted(),
        }));
      equal(sorted(await there()), sorted(kept));
      const { rows } = await read(handle, functions.dynamodbTable(["types"]));
      equal(sorted(rows.filter(({ id }) => id === "live")), sorted(kept));
      equal(rows.length, 3);
      // At the top of an item the server takes base64 alone.
      const top = json("PutItem", { TableName: "types", Item: { ...Key, b: { B: "!!" } } });
      must(/base64/i.test(await refusal(read(handle, top))), "a binary at the top was taken");
      await read(handle, json("DeleteItem", { TableName: "types", Key }));
    });
    await check("a value the API does not have is its own JSON, and leaves its table readable", async () => {
      const top = '"map":{"M":[]},"list":{"L":{}}';
      // As texts, since a literal of the language reads `__proto__` another way than JSON does.
      const inside = [
        '{"FOO":"x"}',
        '{"__proto__":"x"}',
        '{"S":"a","N":"1"}',
        "{}",
        '{"BOOL":"x"}',
        '{"M":[]}',
        '{"L":{}}',
        '"text"',
        "true",
        "null",
      ];
      const members = ['"__proto__":{"S":"own"}', ...inside.map((sent, at) => `"m${at}":${sent}`)].join(",");
      const sent = `{"id":{"S":"live"},${top},"doc":{"M":{${members}}},"all":{"L":[${inside.join(",")}]}}`;
      await read(handle, `{"PutItem":{"TableName":"types","Item":${sent}}}`);
      const expected = JSON.parse(
        `{"id":"live",${top},"doc":{${members.replace('{"S":"own"}', '"own"')}},"all":[${inside.join(",")}]}`,
      );
      // The members of a map come in the server's order.
      const lines = (cell: Loose): Loose =>
        typeof cell !== "object" || cell === null
          ? cell
          : Object.entries(cell)
              .map(([name, member]) => [name, lines(member)])
              .toSorted(([left], [right]) => (left < right ? -1 : 1));
      equal(lines((await there())[0]), lines(expected));
      const { rows } = await read(handle, functions.dynamodbTable(["types"]));
      equal([rows.length, lines(rows.find(({ id }) => id === "live"))], [3, lines(expected)]);
      await tree(handle, { action: "describe", path: ["types"], kind: "table" });
      await read(handle, json("DeleteItem", { TableName: "types", Key }));
    });
    await check("a wrong secret and an unknown key are refused as keys", async () => {
      for (const wrong of [
        { ...keys, secretAccessKey: "wrong-secret" },
        { accessKeyId: "unknown", secretAccessKey: "wrong-secret" },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one key at a time, so a failure names it.
        const refused = await refusal(open(connectionOf(wrong)));
        must(refused.startsWith("The server refused the access key."), refused);
      }
    });
    await check("a role reads what it was granted, and a refused table keeps its declared attributes", async () => {
      const reader = await open(connectionOf(roles.reader as Keys));
      equal((await read(reader, functions.dynamodbTable(["types"]))).rows.length, 2);
      const refused = await refusal(read(reader, functions.dynamodbTable([orders])));
      must(refused.startsWith("The server refused Scan for this key: "), refused);
      const { detail } = await tree(reader, { action: "describe", path: [orders], kind: "table" });
      equal(
        detail.columns.map(({ name }: Loose) => name),
        ["customer", "orderNo", "placedAt", "status"],
      );
      const write = await refusal(read(reader, json("PutItem", { TableName: "types", Item: Key })));
      must(write.startsWith("The server refused PutItem for this key: "), write);
      await impl.close(reader, context());
    });
  }

  await check("a request signed for another region is taken by a server that is not AWS", async () => {
    const other = await open({ ...connectionOf(keys), region: "eu-west-1" });
    equal((await read(other, functions.dynamodbTable(["types"]))).rows.length, 2);
    await impl.close(other, context());
  });

  await check("a table that is not there is refused in the server's words", async () => {
    must(/not found|non-existent/i.test(await refusal(read(handle, functions.dynamodbTable(["nope"])))), "other words");
  });
}
if (input.server !== "aws") await filledChecks();

await check(`no credential in anything that was answered or refused (${seen.length} answers)`, async () => {
  const everything = seen.join("\n");
  equal(secrets.filter((secret) => everything.includes(secret)).length, 0);
});

await impl.close(handle, context());
console.log(`${input.server} on ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
