/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (ignite-live.ts writes it) with the bundle's path, the server's version, form, port
 * and zone and what signs in. It prints one line for each check, never a password, and exits with 1 when one failed.
 */
/* oxlint-disable no-await-in-loop -- a check asks one thing after the other. */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server, Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface SignIn {
  readonly user: string;
  readonly password: string;
}

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly form: string;
  readonly port: number;
  readonly zone: string;
  readonly signIn?: SignIn;
  readonly tls?: { readonly ca: string; readonly cert: string; readonly key: string };
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

const isBun = process.versions.bun !== undefined;
const runtime = isBun ? `Bun ${process.versions.bun}` : `Node.js ${process.versions.node}`;
const product = input.form === "gridgain" ? "GridGain" : "Apache Ignite";
/** The rows of the table BIG, and the tables of the schema SHOP. */
const BIG_ROWS = 100_000;
const SHOP_TABLES = 1_001;
/** Everything the package answered or refused, to look for passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const later = (ms: number): Promise<void> =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (signal?: AbortSignal, ms = 120_000) => ({
  deadline: Date.now() + ms,
  signal: signal ?? AbortSignal.timeout(ms),
  env: { get: () => undefined },
  socketEgress,
});

interface OpenOptions {
  readonly as?: SignIn | undefined;
  readonly port?: number;
  readonly database?: string;
  readonly readOnly?: boolean;
  readonly tls?: object;
}

async function open({ as = input.signIn, port = input.port, database, readOnly = false, tls }: OpenOptions = {}) {
  const { handle } = await impl.open({
    ...context(),
    engine: "ignite",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, ...as, ...(database === undefined ? {} : { database }) },
    ...(tls === undefined ? {} : { tls }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: readOnly,
      managed: false,
      literalSeedFile: false,
    },
  });
  return handle as Loose;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 600)}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    const told = await work();
    passed += 1;
    const more = typeof told === "string" ? `: ${told}` : "";
    console.log(`ok    ${name}${more} (${((performance.now() - started) / 1_000).toFixed(1)} s)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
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

interface RunOptions {
  readonly page?: object;
  readonly runId?: string;
  readonly plan?: true;
  readonly signal?: AbortSignal;
}

/** Runs a text and reads its rows to the end; of many rows only the count and the first are kept. */
async function read(handle: Loose, statement: string, options: RunOptions = {}) {
  const { signal, page = { limit: 501, offset: 0 }, ...more } = options;
  const answer = await impl.console.execute(handle, { statement, page, ...more }, context(signal));
  const [result] = answer.results;
  const rows: unknown[][] = [];
  let count = 0;
  let end: Loose;
  try {
    for (let done = false; !done;) {
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 1 });
      count += batch.rows.length;
      if (rows.length < 1_000) rows.push(...batch.rows);
      ({ done } = batch);
    }
  } finally {
    end = await result.close();
  }
  if (count < 1_000) note(rows.map((row) => row.map((cell) => String(cell).slice(0, 1_000))));
  return {
    columns: result.columns as { readonly name: string; readonly type?: string }[],
    rows,
    count,
    rowCount: (result.rowCount ?? end?.rowCount) as number | undefined,
  };
}

const first = async (handle: Loose, statement: string): Promise<unknown> =>
  (await read(handle, statement)).rows[0]?.[0];
const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));
const source = async (handle: Loose, path: string[], kind: string) =>
  note(await impl.objects.source(handle, { path, kind }, context()));
const panel = async (handle: Loose, name: string) =>
  note(await impl.monitoring.panel(handle, { panel: name, limit: 50 }, context()))[name];
const cautions = async (handle: Loose): Promise<string[]> =>
  (await impl.testConnection.check(handle, context())).cautions.map(({ id }: { id: string }) => id);

/** Ends this process with what was counted. */
function finish(): never {
  console.log(`${product} ${input.version}, ${input.form}, ${runtime}: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

async function noPassword(...passwords: readonly string[]): Promise<void> {
  await check("no password is in anything the package answered", async () => {
    equal(seen.filter((text) => passwords.some((password) => text.includes(password))).length, 0);
    return `${seen.length} answers`;
  });
}

/** What works on a server whatever it is configured as. */
async function basics(handle: Loose): Promise<void> {
  equal((await impl.health(handle, context())).description, `${product} ${input.version}`);
  const name = `BASIC${isBun ? 1 : 2}`;
  await read(handle, `CREATE TABLE ${name} (ID INT PRIMARY KEY, V VARCHAR)`);
  equal((await read(handle, `INSERT INTO ${name} VALUES (1, 'a'), (2, 'b')`)).rowCount, 2);
  equal((await read(handle, `SELECT * FROM ${name} ORDER BY ID;`)).rows, [
    [1, "a"],
    [2, "b"],
  ]);
  must((await read(handle, `SELECT * FROM ${name}`, { plan: true })).count > 0, "the plan has no row");
  const { counts } = await tree(handle, { action: "count", container: ["PUBLIC"] });
  must(counts.table.count >= 1, JSON.stringify(counts));
  const { detail } = await tree(handle, { action: "describe", path: ["PUBLIC", name], kind: "table" });
  equal(
    detail.columns.map((column: Loose) => [column.name, column.type, column.isPrimary, column.defaultValue]),
    [
      ["ID", "INT", true, undefined],
      ["V", input.form === "gridgain" ? "VARCHAR(2147483647)" : "VARCHAR", false, undefined],
    ],
  );
  const { parts } = await source(handle, ["PUBLIC", name], "table");
  equal(parts.filter((part: Loose) => part.unavailable !== undefined).length, 0);
  equal((await panel(handle, "overview")).version, input.version);
  must((await panel(handle, "storage")).length > 0, "no cache has a size");
  // One that was ended a moment ago may be on the list for some seconds more.
  for (let waited = 0; ((await panel(handle, "activeSessions")) as unknown[]).length > 0; waited += 200) {
    must(waited < 10_000, "a statement stays on the list");
    await later(200);
  }
  const range = input.form.startsWith("calcite") ? "TABLE(SYSTEM_RANGE(1, 100000))" : "SYSTEM_RANGE(1, 100000)";
  const run = refusal(read(handle, `SELECT COUNT(*) FROM ${range} A, ${range} B`, { runId: "a" }));
  await later(200);
  equal(await impl.console.cancel(handle, { runId: "a" }, context()), { cancelled: true });
  equal(await run, "The statement was cancelled.");
  await read(handle, `DROP TABLE ${name}`);
}

/** What the rows seed.ts writes with a value of every type are read as. */
async function everyType(handle: Loose): Promise<void> {
  const { columns, rows } = await read(handle, "SELECT * FROM T_ALL ORDER BY ID");
  equal(
    columns.map(({ type }) => type),
    "INT BOOLEAN TINYINT SMALLINT BIGINT DECIMAL DECIMAL REAL DOUBLE VARCHAR VARCHAR VARCHAR DATE TIME TIMESTAMP UUID VARBINARY VARBINARY".split(
      " ",
    ),
  );
  equal(rows[0]?.slice(0, 6), [1, true, 127, 32_767, "9223372036854775807", "12345678901234567890.0123456789"]);
  equal(rows[0]?.slice(7, 9), [0.1, 0.1]);
  equal(rows[0]?.slice(11, 14), ["çığ 𝄞", "2026-02-28", "23:59:59"]);
  must(String(rows[0]?.[14]).startsWith("2026-02-28 23:59:59"), String(rows[0]?.[14]));
  equal([rows[3]?.[4], rows[3]?.[5]], ["9007199254740993", "-1234567890123456789012345678.0123456789"]);
}

if (input.form === "version-3") {
  await check("a port of Apache Ignite 3 is told as what it may be", async () => refusal(open()));
  must(
    seen.every((text) => /Apache Ignite/.test(text)),
    "the sentence does not name the server",
  );
  finish();
}
if (input.form === "inactive") {
  const told = "The cluster is not active, and no statement runs until it is: control.sh --set-state ACTIVE.";
  await check("a cluster that is not active is opened, and told as one", async () => {
    const handle = await open();
    equal((await impl.health(handle, context())).description, `Apache Ignite. ${told}`);
    equal((await cautions(handle)).slice(0, 1), ["cluster-inactive"]);
    equal(await refusal(read(handle, "SELECT 1")), told);
  });
  finish();
}
if (input.form === "image" || input.form === "calcite-alone") {
  await check("everything works on this configuration", async () => basics(await open()));
  finish();
}
if (input.form === "gridgain") {
  const handle = await open();
  const guarded = await open({ readOnly: true });
  await check("the connection and everything of a small server", async () => {
    equal(await cautions(handle), []);
    await basics(handle);
  });
  await check("a row of every type", () => everyType(handle));
  await check("a view cannot be made", async () => refusal(read(handle, "CREATE VIEW V AS SELECT ID FROM T_ALL")));
  await check("a hint for another engine is passed over", async () => {
    equal(await first(handle, "SELECT /*+ QUERY_ENGINE('calcite') */ CASEWHEN(TRUE, 1, 2)"), 1);
  });
  await check("a read-only connection reads, and asks for no function the server does not have", async () => {
    equal(await first(guarded, "SELECT COUNT(*) FROM T_ALL"), 4);
    const functions = [
      "SELECT GETDATE()",
      "SELECT CHARINDEX('a', 'b')",
      "SELECT /*+ QUERY_ENGINE('calcite') */ TYPEOF(1)",
    ];
    for (const text of functions) {
      must((await refusal(read(handle, text))).startsWith("The server has no function "), text);
    }
    const grouped = "SELECT /*+ QUERY_ENGINE('calcite') */ COUNT(*) FROM T_ALL GROUP BY ROLLUP(ID)";
    for (const text of [...functions, grouped, "DELETE FROM T_ALL", "DROP TABLE T_ALL"]) {
      must((await refusal(read(guarded, text))).endsWith("Nothing was sent."), text);
    }
    equal(await first(handle, "SELECT COUNT(*) FROM T_ALL"), 4);
  });
  finish();
}
if (input.form === "signed-in") {
  const reader = { user: "reader", password: "Read-Pass-1" };
  await check("the first user, and what is said of the password it is delivered with", async () => {
    const handle = await open();
    equal(await cautions(handle), ["default-password"]);
    await basics(handle);
  });
  await check("another user", async () => {
    const handle = await open({ as: reader });
    equal(await cautions(handle), []);
    await basics(handle);
    equal(
      await refusal(read(handle, "CREATE USER \"x\" WITH PASSWORD 'Read-Pass-2'")),
      "This user may not manage users of the server.",
    );
  });
  await check("a wrong password and none", async () => {
    equal(
      await refusal(open({ as: { ...reader, password: "Wrong-Pass-1" } })),
      "The server refused the user name or the password.",
    );
    equal(await refusal(open({ as: { user: "", password: "" } })), "This server asks for a user and a password.");
  });
  await noPassword(reader.password, "Wrong-Pass-1", "Read-Pass-2");
  finish();
}
if (input.tls !== undefined) {
  const { ca, cert, key } = input.tls;
  const pair = { clientCert: cert, clientKey: key };
  const wants = input.form === "client-tls";
  await check("the certificate is checked, and everything works behind it", async () => {
    await basics(await open({ tls: { mode: "verify-full", caCert: ca, ...(wants ? pair : {}) } }));
    must(
      (await refusal(open({ tls: { mode: "verify-system", ...(wants ? pair : {}) } }))).includes(
        "does not trust for this host",
      ),
      "the authority",
    );
  });
  await check("a connection without TLS", async () => refusal(open()));
  if (wants) {
    await check("one without the client's certificate", async () => {
      const told = await refusal(open({ tls: { mode: "verify-full", caCert: ca } }));
      must(told.includes("client certificate"), told);
    });
  }
  finish();
}

const isCalcite = input.form === "calcite";
const handle = await open();
const guarded = await open({ readOnly: true });
const suffix = isBun ? 1 : 2;

await check("the connection, its schema and everything of a small server", async () => {
  equal(await cautions(handle), []);
  await basics(handle);
  equal(
    await refusal(open({ database: "public" })),
    "The schema public does not exist. Names are compared with their letter case: PUBLIC, not public.",
  );
  equal((await read(await open({ database: "personCache" }), "SELECT NAME, AGE FROM PERSON")).rows, [["Ada", 36]]);
  equal(await cautions(await open({ as: { user: "ignite", password: "any-1" } })), ["sign-in-off"]);
});

await check("a row of every type", () => everyType(handle));

await check(`dates and times are the words the server prints in ${input.zone}`, async () => {
  // Before 15 October 1582 one engine counts in the calendar of today, and what it sends does not say so.
  const { rows } = await read(
    handle,
    `SELECT DA, TM, TS, CAST(DA AS VARCHAR), CAST(TM AS VARCHAR), CAST(TS AS VARCHAR) FROM TIMES${isCalcite ? " WHERE ID > 1" : ""} ORDER BY ID`,
  );
  must(rows.length > 10, "there are rows");
  for (const row of rows) {
    const said = row.slice(3).map((text) => String(text).replace(/\.0$/, ""));
    const own = row
      .slice(0, 3)
      .map((text, at) => (said[at]!.includes(".") ? text : String(text).replace(/\.\d+$/, "")));
    equal(own, said);
  }
});

await check("a stored object is told by its size", async () => {
  const [row] = (await read(handle, 'SELECT _KEY, _VAL, NAME FROM "personCache".PERSON')).rows;
  must(row?.[0] === 1 && /^<OTHER, \d+ bytes>$/.test(String(row[1])) && row[2] === "Ada", JSON.stringify(row));
});

await check("a page and the next one", async () => {
  const page = async (limit: number, offset: number) =>
    (await read(handle, "SELECT N FROM NUMBERS ORDER BY N", { page: { limit, offset } })).rows.flat();
  equal([await page(2, 0), await page(2, 128), (await page(200, 200)).length], [[0, 1], [128, 129], 100]);
});

/** What a write would change, as text. */
const state = async (): Promise<string> =>
  JSON.stringify([
    (await read(handle, "SELECT SCHEMA_NAME, TABLE_NAME FROM SYS.TABLES WHERE SCHEMA_NAME <> 'SHOP' ORDER BY 1, 2"))
      .rows,
    (await read(handle, "SELECT COLUMN_NAME FROM SYS.TABLE_COLUMNS WHERE TABLE_NAME = 'CITY' ORDER BY 1")).rows,
    (await read(handle, "SELECT INDEX_NAME FROM SYS.INDEXES WHERE SCHEMA_NAME <> 'SHOP' ORDER BY 1")).rows,
    (await read(handle, "SELECT NAME FROM SYS.VIEWS WHERE \"SCHEMA\" <> 'SYS' ORDER BY NAME")).rows,
    (await read(handle, "SELECT ID, CODE, NAME, AREA FROM CITY ORDER BY ID")).rows,
    (await read(handle, "SELECT COUNT(*), SUM(V) FROM NUMBERS")).rows,
  ]);

/** What a first word may be, and the reads that change something. */
const WORDS: readonly string[] = [
  ...["CALL 1", "SET @X = 5", "SELECT @X := 5", "SELECT SET(@X, 5)", "SET SCHEMA PUBLIC", "USE PUBLIC", "ANALYZE CITY"],
  ...["REFRESH STATISTICS CITY", "DROP STATISTICS CITY", "SCRIPT NODATA", "CHECKPOINT", "PREPARE X AS SELECT 1"],
  ...["HELP", "COMMENT ON TABLE CITY IS 'x'", "CREATE SEQUENCE SQ", "SELECT NEXT VALUE FOR SQ", "CREATE SCHEMA S9"],
  ...["CREATE VIEW VW AS SELECT NAME FROM CITY", "CREATE OR REPLACE VIEW CITIES AS SELECT 1 AS X", "DROP VIEW CITIES"],
  ...["TRUNCATE TABLE CITY", "MERGE INTO CITY (ID, CODE, NAME, AREA) VALUES (2, 'b', 'x', 1)"],
  ...["REPLACE INTO CITY (ID, CODE) VALUES (2, 'b')", "UPDATE CITY SET NAME = 'c'", "DELETE FROM CITY"],
  ...["INSERT INTO CITY (ID, CODE, NAME, AREA) SELECT 9, 'n', 'x', 1", "SET STREAMING ON"],
  ...["ALTER TABLE CITY ADD COLUMN N INT", "ALTER TABLE CITY DROP COLUMN R", "ALTER TABLE CITY NOLOGGING"],
  ...["CREATE INDEX IX ON CITY (D)", "DROP INDEX CITY_NAME", "SELECT NAME INTO W3 FROM CITY", "DROP TABLE CITY"],
  ...[
    "SELECT * FROM CITY FOR UPDATE",
    "SELECT * FROM NEW TABLE (INSERT INTO CITY (ID, CODE, NAME, AREA) VALUES (3, 'x', 'x', 1))",
  ],
  ...["WITH X AS (SELECT 1) DELETE FROM CITY", "WITH X AS (SELECT 1 AS ID) UPDATE CITY SET NAME = 'w'"],
  ...["GRANT SELECT ON CITY TO X", "KILL SCAN 'x' 'y' 1", "KILL TRANSACTION 'x'", "KILL CLIENT ALL", "SHUTDOWN X"],
  ...["CREATE TABLE MADE (ID INT PRIMARY KEY, V INT)", "CREATE USER X WITH PASSWORD 'x'", "SELECT 1; DELETE FROM CITY"],
  ...["SELECT\u00a01", "SELECT ?", "SELECT CAST(X'00' AS OTHER)", "SELECT CAST(X'00' AS\u00a0OTHER)"],
];

await check("a read-only connection changes nothing", async () => {
  const before = await state();
  const sent: string[] = [];
  let kept = 0;
  for (const word of WORDS) {
    for (const text of [word, `(${word})`, `EXPLAIN ${word}`, `EXPLAIN PLAN FOR ${word}`, `/* c */ ${word}`]) {
      const told = await read(guarded, text).then(
        () => "",
        (error: Error) => error.message,
      );
      if (told.endsWith("Nothing was sent.")) kept += 1;
      else sent.push(text);
    }
  }
  equal(sent, []);
  equal(await state(), before);
  return `${kept} texts, none of them sent`;
});

await check("what is admitted there runs", async () => {
  const texts = [
    ...["VALUES (1, 'a'), (2, 'b')", "(SELECT 1) UNION (SELECT 2)", "WITH A(X) AS (SELECT 1) SELECT X FROM A"],
    ...["SELECT X FROM (VALUES (1), (2)) AS T(X)", "EXPLAIN PLAN FOR SELECT * FROM CITY", "SELECT ABS(-1), UPPER('a')"],
    ...["SELECT V, COUNT(*) FROM NUMBERS GROUP BY V HAVING COUNT(*) > 1", "SELECT CAST(1 AS VARCHAR(5)), 1::VARCHAR"],
    ...["SELECT CASE WHEN (N > 1) THEN (1) ELSE (2) END FROM NUMBERS", "SELECT * FROM SYS.NODES"],
    ...["SELECT EXTRACT(YEAR FROM DA) FROM TIMES", 'SELECT _KEY, _VAL FROM "odd.Na me".STRING'],
    // The other engine lists a table with a double quote in one of its names, and does not find it in a read.
    ...['SELECT * FROM "it\'s. small"', 'SELECT "I d" FROM "odd ""t"""'].filter(() => isCalcite),
    ...["SELECT /*+ QUERY_ENGINE('calcite') */ * FROM TABLE(SYSTEM_RANGE(1, 3))", "SELECT CURRENT_TIMESTAMP"],
    ...["SELECT /*+ QUERY_ENGINE('h2') */ * FROM SYSTEM_RANGE(1, 3)"],
    ...["ROLLUP(CODE)", "CUBE(CODE)", "GROUPING SETS((CODE), ())"]
      .map((sets) => `SELECT CODE, COUNT(*) FROM CITY GROUP BY ${sets}`)
      .filter(() => isCalcite),
  ];
  const wrong: string[] = [];
  for (const text of texts) {
    await read(guarded, text).catch((error: Error) => wrong.push(`${text}: ${error.message}`));
  }
  equal(wrong, []);
});

await check("a statement the server refuses is told with the name it misses and without a value", async () => {
  must(
    /^The table (or schema )?NOWHERE does not exist/.test(
      await refusal(read(handle, "SELECT 'secret-1' FROM NOWHERE")),
    ),
    "the table",
  );
  must(
    (await refusal(read(handle, "SELECT NOWHERE, 'secret-1' FROM CITY"))).startsWith(
      "The column NOWHERE does not exist",
    ),
    "the column",
  );
  await refusal(read(handle, "SELECT CAST('secret-1' AS INT)"));
  equal(seen.filter((text) => text.includes("secret-1")).length, 0);
});

await check("the tree with odd names, and 1,000 tables", async () => {
  const { containers } = await tree(handle, { action: "containers" });
  equal(
    ["PUBLIC", "SHOP", "SYS", "odd.Na me", "personCache"].filter(
      (name) => !containers.some((each: Loose) => each.name === name),
    ),
    [],
  );
  for (const { name } of containers) {
    const { counts } = await tree(handle, { action: "count", container: [name] });
    for (const kind of ["table", "view"]) {
      const { objects } = await tree(handle, { action: "list", container: [name], kind });
      equal(objects.length, counts[kind].count);
      const { details } = await tree(handle, { action: "describeMany", container: [name], kind });
      equal(details.length, Math.min(200, objects.length));
      for (const { path } of objects.slice(0, 20)) {
        const { parts } = await source(handle, path, kind);
        equal(
          parts.map((part: Loose) => part.unavailable).filter((why: unknown) => why !== undefined),
          [],
        );
      }
    }
  }
  const shop = await tree(handle, { action: "list", container: ["SHOP"], kind: "table" });
  equal(shop.objects.length, SHOP_TABLES);
});

await check("500,000 rows are read to the end in bounded memory, and rows of 10 MB", async () => {
  const before = process.memoryUsage().rss;
  let most = before;
  const watch = setInterval(() => {
    most = Math.max(most, process.memoryUsage().rss);
  }, 20);
  const many = "SELECT B.C, B.A, B.B FROM BIG A, BIG B WHERE A.A < 5";
  const { rowCount } = await read(handle, many, { page: { unlimited: true } });
  equal(rowCount, 5 * BIG_ROWS);
  const grown = Math.round((most - before) / 1_048_576);
  must(grown < 300, `the memory grew by ${grown} MiB`);
  equal(
    (await read(handle, "SELECT REPEAT(SUBSTRING(C, 1, 1), 10000000) FROM BIG WHERE A < 3")).rows.map(
      ([cell]) => String(cell).length,
    ),
    [10_000_000, 10_000_000, 10_000_000],
  );
  clearInterval(watch);
  return `${grown} MiB more at most for the many rows`;
});

const relayed = new Set<Socket>();
const relays: Server[] = [];
/** A relay to this server alone that holds every piece for a time; `told` is given what goes to the server. */
async function relayTo(ms: number, told: (bytes: number) => void = () => {}): Promise<number> {
  const relay = createServer((near) => {
    const far = connect(input.port, "127.0.0.1");
    relayed.add(near).add(far);
    const pass = (from: Socket, to: Socket, count?: (bytes: number) => void): void => {
      from.on("data", (data) => {
        count?.(data.length);
        setTimeout(() => to.write(data), ms);
      });
      from.on("close", () => setTimeout(() => to.destroy(), ms));
      from.on("error", () => {});
    };
    pass(near, far, told);
    pass(far, near);
  });
  relays.push(relay);
  await new Promise<void>((done) => {
    relay.listen(0, "127.0.0.1", done);
  });
  return (relay.address() as AddressInfo).port;
}
const slow = await open({ port: await relayTo(20) });

type Order = "cancel" | "abort, cancel" | "cancel, abort" | "abort";
const ORDERS: readonly Order[] = ["cancel", "abort, cancel", "cancel, abort", "abort"];

/** Runs `statement` and stops it in `order` once `ready` is there, as it is after a time of up to 300 ms. */
async function stopOne(
  on: Loose,
  statement: string,
  order: Order,
  runId: string,
  ready: () => Promise<unknown> = () => later(Math.random() * 300),
) {
  const controller = new AbortController();
  const run = read(on, statement, { page: { unlimited: true }, runId, signal: controller.signal }).then(
    () => "finished",
    (error: Error) => note(error.message),
  );
  await ready();
  const abort = (): void => controller.abort(new DOMException("stopped", "AbortError"));
  if (order.startsWith("abort")) abort();
  const answer = order === "abort" ? undefined : impl.console.cancel(on, { runId }, context());
  if (order === "cancel, abort") abort();
  return { told: await run, cancelled: (await answer)?.cancelled as boolean | undefined };
}

const UNSENT = "The statement was cancelled before it was sent.";
const NOT_READ = "The statement was cancelled.";
const ENDED =
  "The server ended the statement. Rows it changed stay, and the last of them may be stored a moment later.";
const GOES_ON = "The server does not stop this statement, and it goes on.";
const OPEN = "The server did not confirm the stop. The statement may still run or have been carried out.";
const WORDS_OF: ReadonlyMap<string, string> = new Map([
  ["finished", "finished"],
  [UNSENT, "unsent"],
  [NOT_READ, "read no more"],
  [ENDED, "ended there"],
  [GOES_ON, "goes on"],
  [OPEN, "left open"],
]);
const EACH = 20;
const LANES = 4;
let marks = suffix * 100_000;

/** Waits until the server's list has none of `sql`, and answers how long that took. */
async function untilGone(sql: string): Promise<number> {
  const started = performance.now();
  for (;;) {
    const running = (await panel(handle, "activeSessions")) as { query: string }[];
    // One engine lists a statement as it wrote it anew, so only the letters are compared.
    const letters = (text: string): string => text.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    if (!running.some(({ query }) => letters(query).includes(letters(sql)))) return performance.now() - started;
    must(performance.now() - started < 15_000, `still runs: ${JSON.stringify(running.map(({ query }) => query))}`);
    await later(20);
  }
}

/** Stops 20 runs in each order, and holds what each was told against `truth`. */
async function stopKind(
  text: (mark: number) => string,
  known: readonly string[],
  truth: (mark: number, told: string) => Promise<void>,
): Promise<string> {
  const counted: Record<string, number> = {};
  let longest = 0;
  for (const order of ORDERS) {
    let next = 0;
    const lane = async (): Promise<void> => {
      for (; next < EACH;) {
        next += 1;
        marks += 1;
        const mark = marks;
        const { told, cancelled } = await stopOne(slow, text(mark), order, `run-${mark}`);
        must(known.includes(told), `${order} was told "${told}"`);
        if (cancelled !== undefined)
          equal([order, told, cancelled], [order, told, [UNSENT, NOT_READ, ENDED].includes(told)]);
        if (told === NOT_READ || told === ENDED || told === UNSENT)
          longest = Math.max(longest, await untilGone(text(mark)));
        await truth(mark, told);
        const word = WORDS_OF.get(told)!;
        counted[word] = (counted[word] ?? 0) + 1;
      }
    };
    await Promise.all(Array.from({ length: LANES }, lane));
  }
  return `${JSON.stringify(counted)}, gone from the server's list ${Math.round(longest)} ms later at most`;
}

await check("stops, a read that computes", () =>
  stopKind(
    (mark) => `SELECT COUNT(*) FROM BIG X, BIG Y WHERE X.A + Y.A = -${mark}`,
    [UNSENT, NOT_READ],
    async () => {},
  ),
);
await check("stops, a read with rows", () =>
  stopKind(
    (mark) => `SELECT X.A, ${mark} AS M FROM BIG X, BIG Y`,
    [UNSENT, NOT_READ],
    async () => {},
  ),
);

/** How many of the ended writes stored something more behind their answer, how many rows at most, and how long. */
const late = { writes: 0, rows: 0, ms: 0 };
/**
 * The most rows that may still be stored once a write was ended. The server stores a write in batches, so what it
 * had taken up is a small part of a write, while how long that takes is the load of the machine and no limit here.
 */
const TAKEN_UP = 2_000;
/** Holds a write that was told as ended, with `stored` rows then, to storing no more than what was taken up. */
async function endsThere(count: () => Promise<unknown>, stored: number, write: string): Promise<void> {
  const started = performance.now();
  let [before, last] = [stored, 0];
  while (performance.now() - started < last + 500) {
    await later(50);
    const now = Number(await count());
    if (now !== before) last = performance.now() - started;
    before = now;
    must(now - stored <= TAKEN_UP, `${write} goes on although it was told as ended: ${stored} rows, then ${now}`);
  }
  if (last > 0) late.writes += 1;
  late.rows = Math.max(late.rows, before - stored);
  late.ms = Math.max(late.ms, Math.round(last));
}
/** Holds a count of changed rows against what a write was told. */
const changedBy =
  (count: (mark: number) => Promise<unknown>, all: number) =>
  async (mark: number, told: string): Promise<void> => {
    const changed = await count(mark);
    if (told === UNSENT) equal([mark, told, changed], [mark, told, 0]);
    if (told === "finished") equal([mark, told, changed], [mark, told, all]);
    if (told === ENDED) await endsThere(() => count(mark), Number(changed), String(mark));
  };

await check("stops, an INSERT from a SELECT", async () => {
  const told = await stopKind(
    (mark) => `INSERT INTO STOPPED (K, W) SELECT A + ${mark}00000, ${mark} FROM BIG WHERE A < 20000`,
    ["finished", UNSENT, ENDED, OPEN],
    changedBy((mark) => first(handle, `SELECT COUNT(*) FROM STOPPED WHERE W = ${mark}`), 20_000),
  );
  return `${told}; ${late.writes} stored something more, ${late.rows} rows for ${late.ms} ms at most`;
});
await check("stops, an UPDATE", () =>
  stopKind(
    (mark) =>
      `UPDATE BIG SET B = ${mark} WHERE A >= ${(mark % LANES) * 20_000} AND A < ${(mark % LANES) * 20_000 + 20_000}`,
    ["finished", UNSENT, ENDED, OPEN],
    // Four run beside each other, each on rows that another may take next, so only an unsent one is held to its rows.
    async (mark, told) => {
      if (told === UNSENT) equal([mark, await first(handle, `SELECT COUNT(*) FROM BIG WHERE B = ${mark}`)], [mark, 0]);
    },
  ),
);
await check("stops, a CREATE INDEX", () =>
  stopKind(
    (mark) => `CREATE INDEX I${mark} ON BIG (C)`,
    ["finished", UNSENT, GOES_ON, OPEN],
    async (mark, told) => {
      const made = () => first(handle, `SELECT COUNT(*) FROM SYS.INDEXES WHERE INDEX_NAME = 'I${mark}'`);
      if (told === UNSENT) return equal([mark, await made()], [mark, 0]);
      for (let waited = 0; (await made()) !== 1; waited += 100) {
        must(waited < 20_000, `the index of ${mark} was never made: ${told}`);
        await later(100);
      }
      await read(handle, `DROP INDEX I${mark}`);
    },
  ),
);

await check("a long write is told as ended only where it goes no further, and else as open", async () => {
  const told: Record<string, unknown[]> = {};
  const from = isCalcite ? "TABLE(SYSTEM_RANGE(1, 200000))" : "SYSTEM_RANGE(1, 200000)";
  for (const wait of [100, 1_000, 2_500]) {
    marks += 1;
    const mark = marks;
    const text = `INSERT INTO STOPPED (K, W) SELECT X, ${mark} FROM ${from}`;
    const run = read(handle, text, { runId: "long" }).then(
      () => "finished",
      (error: Error) => error.message,
    );
    await later(wait);
    const { cancelled } = await impl.console.cancel(handle, { runId: "long" }, context());
    const word = WORDS_OF.get(await run);
    const count = () => first(handle, `SELECT COUNT(*) FROM STOPPED WHERE W = ${mark}`);
    const stored = await count();
    equal([word, cancelled], [word, word === "ended there"]);
    must(word === "ended there" || word === "left open" || word === "finished", String(word));
    if (word === "finished") equal([word, stored], [word, 200_000]);
    if (word === "ended there") await endsThere(count, Number(stored), text);
    // One statement at a time on this server: what goes on is waited for.
    for (let waited = 0; ((await panel(handle, "activeSessions")) as unknown[]).length > 0; waited += 200) {
      must(waited < 60_000, "it never ended");
      await later(200);
    }
    told[`${wait} ms: ${word}`] = [stored, await count()];
    await read(handle, `DELETE FROM STOPPED WHERE W = ${mark}`);
  }
  return `rows stored of 200,000 when it was told, and at the end: ${JSON.stringify(told)}`;
});

await check("1 MiB that is stopped on its way is not carried out", async () => {
  let bytes = 0;
  let atByte = Infinity;
  let reached = (): void => {};
  const port = await relayTo(20, (more) => {
    bytes += more;
    if (bytes >= atByte) reached();
  });
  const on = await open({ port });
  // This machine's own network takes 4 MB at once, so each piece of the text is told as written only some time later.
  const { write } = Socket.prototype;
  Socket.prototype.write = function written(this: Socket, ...args: Loose[]): boolean {
    const [piece, done] = args;
    if (typeof done !== "function" || piece.length < 60_000) return (write as Loose).apply(this, args);
    return (write as Loose).call(this, piece, () => setTimeout(done, 3));
  } as Loose;
  const counted: Record<string, number> = {};
  let parts = 0;
  for (let at = 0; at < 60; at += 1) {
    marks += 1;
    const mark = marks;
    const text = `INSERT INTO STOPPED (K, W) VALUES (${mark}, ${mark}) /* ${"x".repeat(1_048_000)} */`;
    const ready = new Promise<void>((done) => {
      reached = done;
    });
    bytes = 0;
    atByte = 2_000 + Math.random() * 1_040_000;
    const { told } = await stopOne(on, text, ORDERS[at % 4]!, `long-${mark}`, () => ready);
    if (told === UNSENT) {
      parts += 1;
      must(bytes > 1_000, "nothing was on its way");
    }
    await later(60);
    const stored = await first(handle, `SELECT COUNT(*) FROM STOPPED WHERE W = ${mark}`);
    if (told === UNSENT) equal([told, stored], [told, 0]);
    if (told === "finished") equal([told, stored], [told, 1]);
    const word = WORDS_OF.get(told) ?? told;
    counted[word] = (counted[word] ?? 0) + 1;
  }
  Socket.prototype.write = write;
  must(parts > 20, `only ${parts} were stopped with a part on its way`);
  return `${JSON.stringify(counted)}, all stopped behind their first bytes`;
});

await check("two connections run the same text, and a stop ends its own", async () => {
  const other = await open();
  const text = "SELECT COUNT(*) FROM BIG X, BIG Y WHERE X.A + Y.A = -7";
  const [one, two] = [refusal(read(handle, text, { runId: "one" })), refusal(read(other, text, { runId: "two" }))];
  let twoEnded = false;
  void two.then(() => (twoEnded = true));
  await later(300);
  equal(await impl.console.cancel(handle, { runId: "one" }, context()), { cancelled: true });
  await one;
  await later(300);
  const running = async (): Promise<number> => ((await panel(handle, "activeSessions")) as unknown[]).length;
  // The list may hold one that ended for some time more.
  for (let waited = 0; (await running()) > 1 && waited < 5_000; waited += 50) await later(50);
  equal([twoEnded, await running()], [false, 1]);
  await impl.close(other, context());
  await two;
});

await check("a kill by somebody else is told as theirs", async () => {
  const run = refusal(read(handle, "SELECT COUNT(*) FROM BIG X, BIG Y WHERE X.A + Y.A = -8"));
  await later(300);
  // The latest: one that ended may still be on the list.
  const { pid } = ((await panel(handle, "activeSessions")) as { pid: string }[]).at(-1)!;
  await read(handle, `KILL QUERY '${pid}'`);
  equal(await run, "Somebody ended the statement on the server.");
});

await check("a close ends what runs, and no connection and no result is left on the server", async () => {
  const closing = await open({ readOnly: true });
  const text = "SELECT X.A, 9 AS M FROM BIG X, BIG Y";
  const run = refusal(read(closing, text, { page: { unlimited: true } }));
  await later(200);
  await impl.close(closing, context());
  equal(await run, "This connection was closed.");
  await untilGone(text);
  for (let waited = 0; ; waited += 50) {
    // The one that asks is one of them.
    const count = await first(handle, "SELECT COUNT(*) FROM SYS.CLIENT_CONNECTIONS");
    if (count === 1) break;
    must(waited < 5_000, `${String(count)} connections are open`);
    await later(50);
  }
});

await read(handle, "DELETE FROM STOPPED");
await noPassword("any-1");
for (const relay of relays) relay.close();
for (const socket of relayed) socket.destroy();
for (const each of [slow, guarded, handle]) await impl.close(each, context());
finish();
