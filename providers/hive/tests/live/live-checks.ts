/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (hive-live.ts writes it) with the bundle's path, the server's ports, the authorities
 * and the directory's user. It prints one line for each check, never a password, and exits with 1 when one failed.
 */
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly product: "hive" | "impala" | "kyuubi";
  readonly engine: "hive" | "impala";
  readonly login: "open" | "nosasl" | "ldap" | "guarded";
  readonly binaryPort: number;
  readonly httpPort: number;
  readonly viewPort?: number;
  readonly ca: string;
  readonly otherCa: string;
  readonly slow: string;
  readonly ldap: { readonly user: string; readonly password: string };
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { product, engine, login } = input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const isImpala = engine === "impala";
/** Impala's own default takes no login; the other two take any, and check it in a directory. */
const auth = login === "nosasl" || (isImpala && login === "open") ? "none" : "password";

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for the password in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const context = (signal = AbortSignal.timeout(90_000)) => ({
  deadline: Date.now() + 90_000,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const EDITOR = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

const LOGIN =
  auth === "none"
    ? { thriftAuth: "none", user: "alice" }
    : login === "ldap"
      ? { thriftAuth: "password", ...input.ldap }
      : { thriftAuth: "password", user: "alice", password: "live-check-pass" };
/** The directory's servers of Hive and Impala speak TLS. */
const overTls = login === "ldap" && product !== "kyuubi";
const TLS = overTls ? { tls: { mode: "verify-full", caCert: input.ca } } : {};
const binary = { host: "localhost", port: input.binaryPort, ...LOGIN };
const http = { ...binary, port: input.httpPort, thriftTransport: "http" };

async function open(connection: object = binary, rest: object = {}): Promise<Loose> {
  const answer = await impl.open({
    ...context(),
    engine,
    connectionId: "live",
    connection,
    ...TLS,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
    ...rest,
  });
  const { handle, ...told } = answer;
  note(told);
  return { handle, ...told };
}

const close = (handle: Loose) => impl.close(handle, context());

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right}, got ${left?.slice(0, 1_500)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    const said = await work();
    passed += 1;
    const time = Math.round(performance.now() - started);
    console.log(`ok    ${name} (${time} ms)${typeof said === "string" ? `: ${said}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer));
  return answer;
}

/** What `work` is refused with. */
async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

const start = (handle: Loose, statement: string, request: object = {}, signal?: AbortSignal) =>
  impl.console.execute(handle, { statement, page: { limit: 1_000, offset: 0 }, ...request }, context(signal));

const pull = (source: Loose, maxRows = 100_000) => source.next({ maxRows, maxBytes: 100_000_000, measure: () => 1 });

async function rowsOf(handle: Loose, statement: string, request: object = {}): Promise<unknown[][]> {
  const [source] = (await start(handle, statement, request)).results;
  const rows: unknown[][] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
    const batch = await pull(source);
    for (const row of batch.rows) rows.push(row);
    if (batch.done) break;
  }
  await source.close();
  return note(rows);
}

async function until(holds: () => Promise<boolean>, what: string, ms = 20_000): Promise<number> {
  const started = performance.now();
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (!(await holds())) {
    if (performance.now() - started > ms) throw new Error(`${what} did not come within ${ms} ms`);
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return Math.round(performance.now() - started);
}

/** One of the server's own pages. Hive finds a page by the port of the Host header, so it is given the port it has. */
async function view(path: string, looks = 3): Promise<string> {
  const headers = {
    authorization: `Basic ${Buffer.from("alice:").toString("base64")}`,
    ...(product === "hive" ? { host: "localhost:10002" } : {}),
  };
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get({ host: "127.0.0.1", port: input.viewPort, path, headers }, resolve).on("error", reject);
  });
  const body = await text(response);
  // Where the list does not come, it is asked for again.
  if (product === "kyuubi" && response.statusCode === 500 && body === '{"message":null}' && looks > 1) {
    return view(path, looks - 1);
  }
  if (response.statusCode !== 200) throw new Error(`${path} answered ${response.statusCode}: ${body.slice(0, 500)}`);
  return body;
}
const page = async (path: string): Promise<Loose> => JSON.parse(await view(path));

/**
 * The statements the server itself says are open, asked without the calls under test: Hive's own statement, Impala's
 * page and Kyuubi's REST service.
 */
async function openStatements(observer: Loose): Promise<number> {
  if (product === "hive") return (await rowsOf(observer, "SHOW PROCESSLIST")).length;
  if (product === "impala") return (await page("/queries?json")).in_flight_queries.length;
  const operations = (await page("/api/v1/admin/operations")) as { state: string }[];
  return operations.filter(({ state }) => ["INITIALIZED_STATE", "PENDING_STATE", "RUNNING_STATE"].includes(state))
    .length;
}

async function openSessions(): Promise<number> {
  if (product === "hive") {
    const shown = await view("/hiveserver2.jsp");
    const [, count] = /number of sessions:\s*(\d+)/i.exec(shown.replaceAll(/<[^>]*>/g, " ")) ?? [];
    if (count === undefined) throw new Error("the page of Hive names no number of sessions");
    return Number(count);
  }
  if (product === "impala") return (await page("/sessions?json")).num_active;
  return (await page("/api/v1/sessions")).length;
}

const names = (each: { name: string }[]) => each.map(({ name }) => name).toSorted();
const kinds: Record<string, string[]> = {
  hive: ["table", "view", "materialized_view", "function"],
  impala: ["table", "view", "function"],
  kyuubi: ["table", "view", "materialized_view", "function"],
};

async function logins(): Promise<void> {
  // Without a login over TCP, Hive still wants one over HTTP.
  const ways = login === "nosasl" ? { binary } : { binary, http };
  if (login === "nosasl") await check("HTTP without a login is refused", () => refusal(open(http)));
  for (const [name, connection] of Object.entries(ways)) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`opens over ${name} and reads`, async () => {
      const { handle, serverVersion, engineUser } = await open(connection);
      equal(await rowsOf(handle, "SELECT 1"), [[1]]);
      equal(engineUser, binary.user);
      await close(handle);
      return serverVersion;
    });
  }
  await check("the binary transport on the HTTP port is refused", () => refusal(open({ ...binary, port: http.port })));
  // Impala's binary port is sent nothing of HTTP.
  if (!isImpala) {
    await check("HTTP on the binary port is refused", () => refusal(open({ ...http, port: binary.port })));
  }
  const { password: _, ...withoutPassword } = { password: "", ...binary };
  const others =
    auth === "none"
      ? { ...binary, thriftAuth: "password", password: "some-pass" }
      : { ...withoutPassword, thriftAuth: "none" };
  await check("the other kind of login is refused", () => refusal(open(others)));
  if (overTls) return;
  for (const [name, connection] of Object.entries(ways)) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`TLS over ${name} with a server that has none is refused`, () =>
      refusal(open(connection, { tls: { mode: "verify-full", caCert: input.ca } })),
    );
  }
}

async function directory(): Promise<void> {
  for (const [name, connection] of Object.entries({ binary, http })) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`a wrong password over ${name} is refused`, () =>
      refusal(open({ ...connection, password: "wrong-pass" })),
    );
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`an unknown user over ${name} is refused`, () => refusal(open({ ...connection, user: "eve" })));
    if (!overTls) continue;
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`another authority over ${name} is refused`, () =>
      refusal(open(connection, { tls: { mode: "verify-full", caCert: input.otherCa } })),
    );
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`a name the certificate does not have over ${name} is refused`, () =>
      refusal(open({ ...connection, host: "127.0.0.1" })),
    );
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`plain text over ${name} to a server of TLS is refused`, () =>
      refusal(open(connection, { tls: undefined })),
    );
  }
}

const TYPED = {
  hive: [
    ...[true, -128, -32_768, -2_147_483_648, "9223372036854775807", 1.1, "NaN"],
    ...["12345678901234567890.123456789012345678", 'çöğ\n"x"', "vc", "c    ", String.raw`\x00ff80c3a7`, "0001-01-01"],
    ...["2024-01-02 03:04:05.123456789", "[1,2,null]", '{"k":9007199254740993}', '{"a":1,"b":"x\\"y"}'],
  ],
  impala: [
    ...[true, -128, -32_768, -2_147_483_648, "9223372036854775807", 1.1, "NaN"],
    ...["12345678901234567890.123456789012345678", 'çöğ\n"x"', "vc", "c    ", String.raw`\x00ff80c3a7`, "0001-01-01"],
    "2024-01-02 03:04:05.123456789",
  ],
  kyuubi: [
    ...[true, -128, -32_768, -2_147_483_648, "9223372036854775807", 1.1, "NaN"],
    ...["12345678901234567890.123456789012345678", 'çöğ\n"x"', "vc", "c    ", String.raw`\x00ff80c3a7`, "0001-01-01"],
    ...["2024-01-02 03:04:05.123456", "[1,null]", '{"k":9223372036854775807}', '{"x":1,"y":"a"b"}'],
  ],
};

async function values(handle: Loose): Promise<void> {
  const select = "SELECT * FROM shop.types ORDER BY i";
  const nulls = TYPED[product].map((_, at) => (at === 3 ? 2 : null));
  await check("every type's value is unchanged", async () =>
    equal(await rowsOf(handle, select), [TYPED[product], nulls]),
  );
  await check("every type's value is unchanged over HTTP", async () => {
    const other = await open(http);
    equal(await rowsOf(other.handle, select), [TYPED[product], nulls]);
    await close(other.handle);
  });
  await check("a result names its columns and types", async () => {
    const [source] = (await start(handle, select)).results;
    await source.close();
    return source.columns.map(({ name, type }: Record<string, string>) => `${name} ${type}`).join(", ");
  });
  await check("a write says its rows", async () => {
    const { results } = await start(handle, "INSERT INTO shop.a_b VALUES (1), (2)");
    const { rowCount } = results[0];
    // Kyuubi's engine answers the write with an empty result and no count.
    if (product !== "kyuubi") equal(rowCount, 2);
    return `rowCount ${rowCount}`;
  });
}

async function reading(handle: Loose): Promise<void> {
  const all = "SELECT n, label FROM shop.nums";
  await check("10,000 rows are read in parts", async () => {
    const rows = await rowsOf(handle, all, { page: { unlimited: true } });
    equal([rows.length, new Set(rows.map(([n]) => n)).size], [10_000, 10_000]);
  });
  await check("a page is as many rows as were asked for, and no row more", async () => {
    equal((await rowsOf(handle, all, { page: { limit: 100, offset: 0 } })).length, 100);
  });
  await check("a result closed early leaves nothing on the server", async () => {
    const [source] = (await start(handle, all, { page: { unlimited: true } })).results;
    equal((await pull(source, 10)).rows.length, 10);
    // Kyuubi's page shows a statement until it finished, the others until it is closed.
    if (product !== "kyuubi") equal(await openStatements(handle), 1);
    await source.close();
    return `gone after ${await until(async () => (await openStatements(handle)) === 0, "the end of the statement")} ms`;
  });
  await check("a cancelled statement ends on the server", async () => {
    const runId = "slow";
    const waiting = refusal(start(handle, input.slow, { runId }));
    await until(async () => (await openStatements(handle)) > 0, "the statement");
    const asked = performance.now();
    equal(await impl.console.cancel(handle, { runId }, context()), { cancelled: true });
    const words = await waiting;
    const answered = Math.round(performance.now() - asked);
    const gone = await until(async () => (await openStatements(handle)) === 0, "the end of the statement");
    return `answered after ${answered} ms, gone after ${gone} ms more: ${words}`;
  });
  await check("a statement whose call was stopped ends on the server", async () => {
    const controller = new AbortController();
    const waiting = refusal(start(handle, input.slow, {}, controller.signal));
    await until(async () => (await openStatements(handle)) > 0, "the statement");
    controller.abort();
    const words = await waiting;
    return `gone after ${await until(async () => (await openStatements(handle)) === 0, "the end of the statement")} ms: ${words}`;
  });
  await check("USE holds in its scope alone", async () => {
    await start(handle, "USE shop", { scope: "one" });
    equal((await rowsOf(handle, "SELECT count(*) FROM orders", { scope: "one" }))[0]?.length, 1);
    const elsewhere = await refusal(start(handle, "SELECT count(*) FROM orders", { scope: "two" }));
    await impl.console.endScope(handle, { scope: "one" }, context());
    await impl.console.endScope(handle, { scope: "two" }, context());
    return elsewhere.split("\n")[0];
  });
  await check("a fault says its place", async () => {
    const error = await start(handle, "SELECT id,\n  nope FROM shop.orders").then(
      () => undefined,
      (thrown: Loose) => thrown,
    );
    note(error?.message);
    return `${error?.message.split("\n")[0]}`;
  });
}

async function tree(handle: Loose): Promise<void> {
  const ask = async (request: object) => note(await impl.objects.tree(handle, request, context()));
  const describe = async (name: string, kind = "table") =>
    (await ask({ action: "describe", path: ["shop", name], kind })).detail.columns;
  await check("the databases are listed", async () => {
    const { containers } = await ask({ action: "containers" });
    equal(
      names(containers).filter((name) => ["default", "shop"].includes(name)),
      ["default", "shop"],
    );
    return names(containers).join(", ");
  });
  await check("the objects are counted and listed by kind", async () => {
    const { counts } = await ask({ action: "count", container: ["shop"] });
    const listed: Record<string, string[]> = {};
    for (const kind of kinds[product] as string[]) {
      // oxlint-disable-next-line no-await-in-loop -- one read follows another.
      listed[kind] = names((await ask({ action: "list", container: ["shop"], kind })).objects);
      equal(listed[kind]?.length, counts[kind].count);
    }
    equal([listed.view, listed.function?.length], [["v_orders"], 1]);
    return JSON.stringify(listed);
  });
  await check("a_b is not taken for axb", async () => {
    equal([names(await describe("a_b")), names(await describe("axb"))], [["x1"], ["x2"]]);
  });
  await check("a table's columns are in the order of its rows", async () => {
    const columns = await describe("orders");
    equal(
      columns.map((column: { name: string }) => column.name),
      ["id", "customer", "amount", "day", "region"],
    );
    return columns.map(({ name, type }: Record<string, string>) => `${name} ${type}`).join(", ");
  });
  await check("every table is described in one read", async () => {
    const { details } = await ask({ action: "describeMany", container: ["shop"], kind: "table" });
    const { objects } = await ask({ action: "list", container: ["shop"], kind: "table" });
    equal(details.length, objects.length);
    equal(details.filter(({ columns }: Loose) => columns.length === 0).length, 0);
  });
  const withSource = (kinds[product] as string[]).filter(
    (kind) => (kind !== "function" || isImpala) && (kind !== "materialized_view" || product === "hive"),
  );
  for (const kind of withSource) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`the source of a ${kind} is the server's`, async () => {
      const { objects } = await ask({ action: "list", container: ["shop"], kind });
      const [{ path }] = objects;
      const { parts } = note(await impl.objects.source(handle, { path, kind }, context()));
      return `${path.join(".")}: ${parts[0].text.split("\n")[0]}`;
    });
  }
}

const READS = [
  "SELECT count(*) FROM shop.orders",
  "WITH a AS (SELECT id FROM shop.orders) SELECT max(id) FROM a",
  "SHOW TABLES IN shop",
  "DESCRIBE shop.orders",
  "EXPLAIN SELECT id FROM shop.orders",
];
const WRITES = [
  "INSERT INTO shop.a_b VALUES (3)",
  "/* a read */ insert into shop.a_b values (3)",
  "WITH a AS (SELECT 3 x1) INSERT INTO shop.a_b SELECT x1 FROM a",
  "FROM shop.axb INSERT INTO shop.a_b SELECT x2",
  "EXPLAIN ANALYZE INSERT INTO shop.a_b VALUES (3)",
  "DROP TABLE shop.a_b",
  "TRUNCATE TABLE shop.a_b",
  "SET a=1",
  "SELECT reflect('a', 'b')",
  "SELECT IDENTIFIER('reflect')('a', 'b')",
  "WITH a AS (SELECT _a-- 0X41) INSERT INTO shop.a_b SELECT 3\n",
  "WITH a AS (SELECT _-- 0X41) INSERT INTO shop.a_b SELECT 3\n",
  "WITH a AS (SELECT __-- 0X41) INSERT INTO shop.a_b SELECT 3\n",
  "WITH a AS (SELECT _a.b:c-- 0X41) INSERT INTO shop.a_b SELECT 3\n",
  "WITH a AS (SELECT _a-- 0X41) FROM shop.axb INSERT INTO shop.a_b SELECT x2\n",
  "SELECT matchpath('a')",
  "SELECT get_sql_schema('a')",
  "SELECT 1; DROP TABLE shop.a_b",
  "CREATE TABLE shop.other (a INT)",
];

async function readOnly(handle: Loose): Promise<void> {
  const state = async () => [
    await rowsOf(handle, "SELECT count(*) FROM shop.a_b"),
    names((await impl.objects.tree(handle, { action: "list", container: ["shop"], kind: "table" }, context())).objects),
  ];
  const guarded = { editor: { ...EDITOR, refuseWrites: true }, agent: { ...EDITOR, readOnly: true } };
  for (const [name, policy] of Object.entries(guarded)) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`read-only for the ${name}: reads run and no write reaches the server`, async () => {
      const before = await state();
      const other = await open(binary, { policy });
      for (const statement of READS) {
        // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
        await rowsOf(other.handle, statement);
      }
      for (const statement of WRITES) {
        // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
        const words = await refusal(start(other.handle, statement));
        if (!words.endsWith("Nothing was sent.")) throw new Error(`${statement}: ${words}`);
      }
      await close(other.handle);
      equal(await state(), before);
      return `${READS.length} reads, ${WRITES.length} writes refused`;
    });
  }
}

async function everything(): Promise<void> {
  await check("the other product's connection is refused", () =>
    refusal(open(binary, { engine: isImpala ? "hive" : "impala" })),
  );
  await check("a missing database is refused", () => refusal(open({ ...binary, database: "nope" })));
  const { handle } = await open();
  await values(handle);
  await reading(handle);
  await tree(handle);
  await readOnly(handle);
  await check("the server is described and answers in time", async () => {
    const { description, roundTripMs } = note(await impl.health(handle, context()));
    return `${description}, ${roundTripMs} ms`;
  });
  await close(handle);
  await check("a closed connection leaves no session", noSession);
  for (const [name, connection] of Object.entries({ binary, http })) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`opens over ${name} that were stopped leave no session`, async () => {
      const stopped = await stoppedEach(16, async (signal) => {
        await close((await open(connection, { signal })).handle);
      });
      return `${stopped} of 16 stopped, ${await noSession()}`;
    });
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`statements over ${name} stopped while their session opens leave no session`, async () => {
      const other = await open(connection);
      const stopped = await stoppedEach(4, async (signal) => {
        await (await start(other.handle, "SELECT 1", {}, signal)).results[0].close();
      });
      await close(other.handle);
      return `${stopped} of 4 stopped, ${await noSession()}`;
    });
  }
}

async function noSession(): Promise<string> {
  return `none after ${await until(async () => (await openSessions()) === 0, "the end of the sessions")} ms`;
}

/** Runs `work` `times` at once, each stopped a little later than the last, and answers how many did not finish. */
async function stoppedEach(times: number, work: (signal: AbortSignal) => Promise<void>): Promise<number> {
  const runs = Array.from({ length: times }, async (_, at) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1 + at);
    return work(controller.signal).then(
      () => 0,
      (error: Error) => {
        if (!/cancel/i.test(error.message)) throw error;
        return 1;
      },
    );
  });
  const stopped = (await Promise.all(runs)).reduce<number>((sum, one) => sum + one, 0);
  // A session the server was still opening is not on its list yet.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  if (stopped === 0) throw new Error("none was stopped in time");
  return stopped;
}

async function fewRights(): Promise<void> {
  const { handle } = await open({ ...binary, user: "bob", database: "shop" });
  await check("a user of few rights reads what is granted and is refused the rest", async () => {
    equal(await rowsOf(handle, "SELECT * FROM shared"), [[1]]);
    return (await refusal(start(handle, "SELECT * FROM mine"))).slice(0, 120);
  });
  await check("a table the user may not read is left out of the description, and the others are there", async () => {
    const request = { action: "describeMany", container: ["shop"], kind: "table" };
    const { details, truncated } = note(await impl.objects.tree(handle, request, context()));
    equal(
      details.map(({ path }: { path: string[] }) => path[1]),
      ["shared"],
    );
    return truncated.reason;
  });
  await close(handle);
}

console.log(`\n${product}, ${login}, under ${runtime}`);
await logins();
if (login === "ldap") await directory();
if (login === "open") await everything();
if (login === "guarded") await fewRights();
await check("no answer and no refusal holds the password", async () => {
  const { password } = { password: undefined, ...LOGIN } as { password?: string };
  if (password !== undefined) equal(seen.filter((text) => text.includes(password)).length, 0);
  return `${seen.length} looked at`;
});
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
