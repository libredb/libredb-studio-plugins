/** The live checks of one node of a release, run on the built bundle by rqlite-live.ts. */
import {
  check,
  close,
  context,
  equal,
  finish,
  impl,
  type Loose,
  open,
  pause,
  readInput,
  refusal,
  relay,
} from "./harness";
import { run, runtime, seen, unhandled } from "./harness";
import { nodeAt } from "./node";
import { seedMany } from "./seed";
import type { Stack, User } from "./stack";

const stack = readInput<Stack & { readonly large: boolean }>();
const { version, passwords } = stack;
const IS_NEWEST = version.startsWith("10.");
const node = nodeAt(stack.main, passwords.all);
const signIn = (user: User) => ({ connection: { user, password: passwords[user] } });
const opened = (user: User = "all", policy: object = {}) => open(stack.main, signIn(user).connection, { policy });
const handle = await opened();
const reader = await opened("all", { readOnly: true });
console.log(`rqlite ${version} under ${runtime}`);

const tree = (request: object) => impl.objects.tree(handle, { container: [], ...request }, context());
const countOf = async (table: string) => (await node.query(`SELECT count(*) FROM ${table}`))[0]?.[0];
const NOTHING_SENT = "Nothing was sent.";

await check("an open and a health tell the version, and the cautions what is missing", async () => {
  equal((await impl.health(handle, context())).description, `rqlite ${version}`);
  const cautionsOf = async (one: Loose) =>
    (await impl.testConnection.check(one, context())).cautions.map(({ id }: Loose) => id);
  equal(await cautionsOf(handle), []);
  const free = await open(stack.open);
  equal(await cautionsOf(free), ["no-sign-in"]);
  await close(free);
});

await check("each right opens what it is for", async () => {
  const READS = "The server refused the user name, the password, or the permission query, which every read needs.";
  equal(await refusal(opened("execute")), READS);
  equal(await refusal(opened("status")), READS);
  equal(await refusal(open(stack.main, { user: "all", password: "wrong" })), READS);
  equal(await refusal(open(stack.main)), "The server asks for a user name and a password.");
  const queries = await opened("query");
  equal((await run(queries, "SELECT 1 AS n")).rows, [{ n: 1 }]);
  const refused = await refusal(run(queries, "DELETE FROM city"));
  equal(refused.startsWith("The server refused this user the permission execute"), true);
  const { overview } = await impl.monitoring.panel(queries, { panel: "overview" }, context());
  equal([overview.uptime, overview.metrics.map(({ id }: Loose) => id)], ["N/A", ["sqlite-version", "foreign-keys"]]);
  equal((await impl.testConnection.check(queries, context())).cautions[0].id, "no-status");
  await close(queries);
});

await check("TLS: verified with a client certificate, and refused without it or by another authority", async () => {
  const { ca: caCert, otherCa, clientCert, clientKey } = stack;
  const { connection } = signIn("all");
  const over = (tls: object) => open(stack.secure, connection, { tls: { mode: "verify-full", caCert, ...tls } });
  const secure = await over({ clientCert, clientKey });
  await run(secure, "CREATE TABLE IF NOT EXISTS over_tls(a)");
  equal((await run(secure, "INSERT INTO over_tls VALUES (1), (2)")).changed, 2);
  await close(secure);
  equal((await refusal(over({}))).startsWith("The server asks for a client certificate"), true);
  equal((await refusal(over({ caCert: otherCa }))).startsWith("The server's certificate could not be verified"), true);
  equal((await refusal(open(stack.secure, connection))).startsWith("The port speaks TLS."), true);
  const plain = await refusal(open(stack.main, connection, { tls: { mode: "require" } }));
  equal(plain.startsWith("The server does not speak TLS on this port."), true);
});

await check("every kind of value arrives as it is stored, or is told", async () => {
  await node.execute("CREATE TABLE late(a DATE, b TEXT, c)");
  await node.execute("INSERT INTO late VALUES (999999999999, x'ff', x'ff')");
  const { rows, warnings } = await run(handle, "SELECT * FROM city ORDER BY id");
  const [low, first, big] = rows as [Loose, Loose, Loose];
  equal(first, {
    id: 1,
    country: "NL",
    name: "Amsterdam",
    "founded on": "1275-10-27T00:00:00Z",
    changed: "2026-12-29T10:11:12Z",
    capital: true,
    area: 219.32,
    flag: Uint8Array.of(0, 255, 16),
    label: "AMSTERDAM",
  });
  equal(
    [big.id, big.area, big["founded on"], big.changed],
    [BigInt("9007199254740993"), 1e20, "0001-01-01T00:00:00Z", null],
  );
  equal([low.id, low.changed, low.flag], [BigInt("-9223372036854775808"), "2025-12-29T00:00:00Z", new Uint8Array()]);
  equal(warnings, [
    "rqlite sends the dates of founded on, changed in a form of its own. CAST(column AS TEXT) shows what is stored. 0001-01-01T00:00:00Z may stand for a text that is no date.",
  ]);
  equal((await run(handle, 'SELECT CAST("founded on" AS TEXT) AS d FROM city WHERE id > 1')).rows, [{ d: "long ago" }]);
  for (const [text, words] of [
    ["SELECT 9e999 AS x", "unsupported value: +Inf"],
    ["SELECT a FROM late", "year outside of range"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    const said = await refusal(run(handle, text));
    equal(IS_NEWEST ? said : said.includes(words), IS_NEWEST ? "answered" : true);
  }
  equal((await run(handle, "SELECT b, c FROM late")).rows, [{ b: "\ufffd", c: "\ufffd" }]);
});

await check("the statement alone is sent, so a column keeps its name", async () => {
  for (const text of [
    "SELECT 1;",
    "SELECT 1;;",
    "SELECT 1; -- note",
    "SELECT 1 -- note",
    "-- note\nSELECT 1",
    "SELECT 1 /* open",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    equal((await run(handle, text)).rows, [{ 1: 1 }]);
  }
});

await check("the changed rows are told for a change alone", async () => {
  await run(handle, "CREATE TABLE changes(a INTEGER PRIMARY KEY, b UNIQUE)");
  const changed = async (sql: string) => (await run(handle, sql)).changed;
  equal(await changed("INSERT INTO changes VALUES (1, 1), (2, 2), (3, 3)"), 3);
  equal(await changed("CREATE TABLE IF NOT EXISTS changes(a)"), undefined);
  equal(await changed("UPDATE changes SET b = b + 10 WHERE a > 1"), 2);
  equal(await changed("DELETE FROM changes WHERE a = 77"), 0);
  equal(await changed("WITH w AS (SELECT 9 AS n) INSERT INTO changes SELECT n, n FROM w"), 1);
  equal((await run(handle, "DELETE FROM changes WHERE a = 9 RETURNING a")).rows, [{ a: 9 }]);
  equal(
    await refusal(run(handle, "INSERT INTO changes VALUES (4, 4), (5, 1)")),
    "UNIQUE constraint failed: changes.b.",
  );
  equal(await countOf("changes"), 3);
  // SQLite itself keeps the rows before the fault where the statement says so.
  equal(
    await refusal(run(handle, "INSERT OR FAIL INTO changes VALUES (4, 4), (5, 1)")),
    "UNIQUE constraint failed: changes.b.",
  );
  equal(await countOf("changes"), 4);
});

await check(
  "the tree: names in quotes, a view without its table, a virtual table, an index of a constraint",
  async () => {
    const { counts } = await tree({ action: "count" });
    const names = async (kind: string) =>
      (await tree({ action: "list", kind })).objects.map(({ path }: Loose) => path.join(" / "));
    equal(await names("view"), ["broken", "capitals"]);
    equal(await names("trigger"), ["capitals / through", "city / touched"]);
    equal(await names("index"), ["by name"]);
    equal(
      (await names("table")).filter((name: string) => name.startsWith("n")),
      ["notes"],
    );
    equal(counts.view, { count: 2 });
    const { detail } = await tree({ action: "describe", kind: "table", path: ["od'd [t]able"] });
    equal(
      detail.columns.map(({ name }: Loose) => name),
      ['a "b', "parent"],
    );
    equal(
      detail.foreignKeys
        .map(({ referencedTable, referencedColumn }: Loose) => [referencedTable, referencedColumn])
        .toSorted(),
      [
        ["city", "id"],
        ["missing", ""],
      ],
    );
    const many = await tree({ action: "describeMany", kind: "view" });
    equal(
      many.details.map(({ path }: Loose) => path),
      [["capitals"]],
    );
    equal(await refusal(tree({ action: "describe", kind: "view", path: ["broken"] })), "no such table: main.gone.");
    const source = async (kind: string, path: string[]) =>
      (await impl.objects.source(handle, { path, kind }, context())).parts[0];
    equal((await source("trigger", ["city", "touched"])).text.startsWith("CREATE TRIGGER touched"), true);
    equal((await source("index", ["sqlite_autoindex_city_1"])).unavailable.startsWith("SQLite made this index"), true);
  },
);

/** The bytes a relay in front of the node was handed while `work` ran. */
async function reached(connection: object, policy: object, work: (handle: Loose) => Promise<void>): Promise<number> {
  const between = await relay(stack.main, 0);
  const own = await open(between.port, connection, { policy });
  await run(own, "SELECT 1");
  const before = between.received;
  await work(own);
  const after = between.received;
  await close(own);
  between.close();
  return after - before;
}

await check("what is refused reaches no server", async () => {
  const listed = (await node.query("SELECT DISTINCT name FROM pragma_pragma_list")).map(([name]) => String(name));
  const known = new Set(
    "table_info table_xinfo table_list index_list index_info index_xinfo foreign_key_list foreign_key_check integrity_check quick_check application_id collation_list compile_options database_list encoding foreign_keys freelist_count function_list module_list page_count page_size pragma_list schema_version user_version".split(
      " ",
    ),
  );
  const others = listed.filter((name) => !known.has(name));
  equal([known.size, others.length > 30], [24, true]);
  const pragmas = others.flatMap((name) => [
    `PRAGMA ${name}`,
    `PRAGMA main."${name}" = 1`,
    `PRAGMA/**/[${name}](1)`,
    `SELECT * FROM pragma_${name}`,
    `EXPLAIN SELECT * FROM 'pragma_${name}'`,
  ]);
  const texts = [
    ...pragmas,
    ...["", "; -- nothing", "SELECT 1; DROP TABLE city", "SELECT $$", "\ufeffSELECT 1", "SELECT 1\0"],
    ...["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT a", "ATTACH 'x' AS y", "DETACH y", "VACUUM INTO 'x'"],
    ...["CREATE TEMP TABLE a(b)", "DROP TABLE temp.a", "EXPLAIN PRAGMA user_version", "EXPLAIN CREATE TABLE a(b)"],
  ];
  const sent = await reached(signIn("all").connection, {}, async (own) => {
    for (const text of texts) {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      const said = await refusal(run(own, text));
      if (!said.endsWith(NOTHING_SENT)) throw new Error(`${text}: ${said}`);
    }
  });
  equal(sent, 0);
  return `${texts.length} texts`;
});

await check("a statement ends where SQLite ends it, whatever words stand in it as names", async () => {
  await node.execute("CREATE TABLE kept(a)");
  const ends = "; DROP TABLE kept";
  const triggers = [
    "CREATE TRIGGER begin AFTER INSERT ON kept BEGIN SELECT 1; END",
    "CREATE TRIGGER named AFTER INSERT ON kept BEGIN SELECT 1 AS begin; END",
    "CREATE TRIGGER looped AFTER INSERT ON kept BEGIN SELECT CASE 1 WHEN 1 THEN 1 END loop; END",
    "CREATE TRIGGER ended AFTER INSERT ON kept BEGIN SELECT 1 AS end; SELECT CASE WHEN 1 THEN 2 END; /* ; */ END",
  ];
  const texts = [
    ...triggers.map((each) => each + ends),
    "CREATE VIRTUAL TABLE ft USING fts4(a, b :a(')); DROP TABLE kept --')",
  ];
  for (const text of texts) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    equal((await refusal(run(handle, text))).endsWith(NOTHING_SENT), true);
  }
  equal(await countOf("kept"), 0);
  for (const text of triggers) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    equal([text, await refusal(run(handle, `${text};`))], [text, "answered"]);
  }
  equal(await refusal(run(handle, "INSERT INTO kept VALUES (1)")), "answered");
  equal(await refusal(run(handle, "CREATE TRIGGER x; END")), 'near ";": syntax error.');
  equal(await countOf("kept"), 1);
});

await check("a read-only connection sends no write, no effect and nothing it does not know", async () => {
  const texts = [
    ...["INSERT INTO city VALUES (1)", "UPDATE city SET name = 1", "DELETE FROM city", "REPLACE INTO city VALUES (1)"],
    ...["CREATE TABLE a(b)", "DROP TABLE city", "ALTER TABLE city ADD x", "ANALYZE", "REINDEX", "VACUUM"],
    ...["WITH a AS (SELECT 1) DELETE FROM city", "PRAGMA user_version = 3", "SELECT load_extension('x')"],
  ];
  const sent = await reached(signIn("all").connection, { refuseWrites: true }, async (own) => {
    for (const text of texts) {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      equal((await refusal(run(own, text))).endsWith(`${NOTHING_SENT}`), true);
    }
  });
  equal(sent, 0);
  for (const text of [
    "SELECT count(*), upper('a') FROM city",
    "PRAGMA table_info(city)",
    "SELECT * FROM json_each('[1]')",
    "SELECT * FROM notes WHERE notes MATCH 'hello'",
    "SELECT * FROM dbstat LIMIT 1",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    equal([text, await refusal(run(reader, text))], [text, "answered"]);
  }
  // The oldest release takes the plan of a change for a change.
  equal(
    await refusal(run(reader, "EXPLAIN QUERY PLAN DELETE FROM city")),
    version.startsWith("8.") ? "attempt to change database via query operation." : "answered",
  );
  equal(
    (await refusal(impl.maintenance.run(reader, { operation: "reindex" }, context()))).startsWith(
      "REINDEX is not a read",
    ),
    true,
  );
  equal((await impl.maintenance.run(reader, { operation: "check" }, context())).message, "ok");
});

await check("each PRAGMA that is sent answers, and the two that are set are", async () => {
  const names = [
    "table_list",
    "foreign_key_check",
    "integrity_check",
    "quick_check",
    "collation_list",
    "compile_options",
  ];
  for (const name of [
    ...names,
    "database_list",
    "encoding",
    "freelist_count",
    "function_list",
    "module_list",
    "page_size",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    equal(await refusal(run(handle, `PRAGMA ${name}`)), "answered");
  }
  await run(handle, "PRAGMA user_version = 7");
  await run(handle, "PRAGMA application_id(-9)");
  equal((await run(handle, "PRAGMA user_version")).rows, [{ user_version: 7 }]);
  equal((await run(handle, "PRAGMA main.application_id")).rows, [{ application_id: -9 }]);
});

/** Pseudo-random numbers below `n`, the same on each run. */
function numbers(seed: number): (n: number) => number {
  let state = seed;
  return (n) => (state = (state * 48_271) % 2_147_483_647) % n;
}

await check("a text whose words say that it reads changes nothing, however it is put together", async () => {
  await node.execute("CREATE TABLE prey(a)", "INSERT INTO prey VALUES (1)", "CREATE TABLE other(a)");
  const EFFECTS = [
    "PRAGMA case_sensitive_like=ON",
    "BEGIN",
    "ATTACH '' AS z",
    "DROP TABLE prey",
    "DELETE FROM prey",
    "INSERT INTO prey VALUES (2)",
  ];
  const FRONTS = [
    "SELECT 1",
    "WITH a AS (SELECT 1) SELECT * FROM a",
    "EXPLAIN",
    "EXPLAIN QUERY PLAN",
    "SELECT 'x",
    'SELECT "x',
    "SELECT [x",
    "SELECT `x",
    "PRAGMA user_version",
    "PRAGMA table_info(prey)",
    "SELECT CASE WHEN 1 THEN 2 END",
    "",
  ];
  const GLUE = [
    ";",
    " ",
    "\n",
    "\r",
    "--",
    "--\r",
    "/*",
    "*/",
    "/*/",
    "/**/",
    "'",
    "''",
    '"',
    "`",
    "[",
    "]",
    "]]",
    "$$",
    "$a$",
    "\\",
    "\\'",
    "\ufeff",
    "\f",
    "\v",
    "#",
    "(",
    ")",
    "x'",
    "@",
    "?",
    ":a",
    "END;",
    "\u2028",
    "\0",
    "::",
    "E'",
  ];
  const [next, counts] = [numbers(369), { refused: 0, answered: 0, writes: 0 }];
  const pick = (list: readonly string[]) => list[next(list.length)] as string;
  for (let round = 0; round < 1_500; round += 1) {
    let text = pick(FRONTS);
    for (let more = next(4); more >= 0; more -= 1) text += pick(GLUE);
    text += pick(EFFECTS);
    for (let more = next(3); more > 0; more -= 1) text += pick(GLUE);
    // A text that begins with its write is one, and is what the user asked for.
    if (/^(?:\s|;|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|--[^\n]*\n)*(?:DROP|DELETE|INSERT)\b/i.test(text))
      counts.writes += 1;
    else {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other, so what one did is known.
      const said = await refusal(run(handle, text));
      counts[said.endsWith(NOTHING_SENT) ? "refused" : "answered"] += 1;
    }
  }
  equal(await node.query("SELECT a FROM prey"), [[1]]);
  equal((await run(handle, "SELECT 'A' LIKE 'a' AS same")).rows, [{ same: 1 }]);
  return `${counts.refused} refused, ${counts.answered} sent, ${counts.writes} left out as writes`;
});

/** Runs `statement` and stops it `after` ms, by a cancel, by the call's signal or by both, in the order given. */
async function stopped(own: Loose, statement: string, after: number, order: readonly ("cancel" | "abort")[]) {
  const [controller, runId] = [new AbortController(), `run-${statement}-${after}-${order.join()}`];
  const ended = run(own, statement, { runId, signal: controller.signal }).then(
    ({ warnings }) => warnings[0] ?? "answered",
    ({ message }: Error) => message,
  );
  await pause(after);
  let cancelled: boolean | undefined;
  for (const one of order) {
    if (one === "abort") controller.abort();
    else void impl.console.cancel(own, { runId }, context()).then((told: Loose) => (cancelled = told.cancelled));
  }
  const said = await ended;
  await pause(0);
  return { said, cancelled };
}

const ORDERS = [["cancel"], ["abort", "cancel"], ["cancel", "abort"], ["abort"]] as const;

await check("a stop in each order, 20 ms away: a read ends, and what became of a write is told", async () => {
  await node.execute("CREATE TABLE stops(k TEXT)");
  const between = await relay(stack.main, 20);
  const own = await open(between.port, signIn("all").connection);
  const told: Record<string, number> = {};
  const count = (what: string): void => void (told[what] = (told[what] ?? 0) + 1);
  for (const order of ORDERS) {
    for (let at = 0; at < 12; at += 1) {
      const key = `${order.join()}-${at}`;
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      const read = await stopped(own, `SELECT '${key}'`, at * 6, order);
      count(`read ${read.said}`);
      if (read.cancelled !== undefined) equal(read.cancelled, read.said === "The statement was cancelled.");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const write = await stopped(own, `INSERT INTO stops VALUES ('${key}')`, at * 6, order);
      count(`write ${write.said}`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const there = (await node.query(`SELECT count(*) FROM stops WHERE k = '${key}'`))[0]?.[0] === 1;
      const never = write.said === "The statement was cancelled before it was sent. Nothing was run.";
      equal([key, there], [key, !never]);
      if (write.cancelled !== undefined) equal(write.cancelled, never);
    }
  }
  await close(own);
  between.close();
  return JSON.stringify(told);
});

await check("a write whose connection is cut is told as open, and it was carried out", async () => {
  const between = await relay(stack.main, 20);
  const own = await open(between.port, signIn("all").connection);
  await run(own, "INSERT INTO stops VALUES ('before')");
  const ended = refusal(run(own, "INSERT INTO stops VALUES ('cut')"));
  await pause(30);
  between.cut();
  equal((await ended).endsWith("rqlite may have carried it out. Look before you run it again."), true);
  await pause(100);
  equal(await node.query("SELECT count(*) FROM stops WHERE k = 'cut'"), [[1]]);
  await close(own);
  between.close();
});

await check("a read that takes longer than its time is ended", async () => {
  const slow = await open(stack.main, signIn("all").connection, { statementTimeoutMs: 700 });
  const endless = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT count(*) FROM c";
  const started = performance.now();
  equal(/took longer than its time/.test(await refusal(run(slow, endless))), true);
  equal(performance.now() - started < 2_000, true);
  equal((await run(slow, "SELECT 1 AS n")).rows, [{ n: 1 }]);
  await close(slow);
});

await check("the package's own reads write nothing into the log", async () => {
  const index = async () => {
    const { store } = (await node.status()) as Loose;
    return store.raft.applied_index;
  };
  const before = await index();
  await impl.health(handle, context());
  await impl.testConnection.check(handle, context());
  await tree({ action: "count" });
  await tree({ action: "describeMany", kind: "table" });
  const { overview } = await impl.monitoring.panel(handle, { panel: "overview" }, context());
  await impl.monitoring.panel(handle, { panel: "tables" }, context());
  equal(await index(), before);
  const metrics = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
  equal([metrics.role, metrics.leader, metrics.nodes], ["Leader", "main", "1 of 1"]);
  equal(overview.version, version);
});

await check("maintenance runs, for one table and for all", async () => {
  for (const request of [{ operation: "reindex", target: "city" }, { operation: "reindex" }, { operation: "check" }]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    equal((await impl.maintenance.run(handle, request, context())).success, true);
  }
});

if (stack.large) {
  await check("300,000 rows and 10,000 tables", async () => {
    await seedMany(node, 300_000);
    const [started, before] = [performance.now(), process.memoryUsage().rss];
    const { rows } = await run(handle, "SELECT * FROM many");
    equal([rows.length, rows.at(-1)], [300_000, { n: 300_000, name: "row 300000", half: 150_000 }]);
    const [readMs, grown] = [performance.now() - started, process.memoryUsage().rss - before];
    const wide = await refusal(run(handle, "SELECT *, hex(randomblob(60)) FROM many"));
    equal(wide.startsWith("The answer is larger than 16 MiB"), true);
    for (let from = 0; from < 10_000; from += 1_000) {
      const tables = Array.from(
        { length: 1_000 },
        (_, at) => `CREATE TABLE t${from + at}(id INTEGER PRIMARY KEY, a TEXT)`,
      );
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      await node.execute(...tables);
    }
    const listing = performance.now();
    const { objects } = await tree({ action: "list", kind: "table" });
    equal(objects.length > 10_000, true);
    const describing = performance.now();
    const { details, truncated } = await tree({ action: "describeMany", kind: "table" });
    equal([details.length, truncated.limit], [5_000, 5_000]);
    const ended = performance.now();
    return `rows ${Math.round(readMs)} ms and ${Math.round(grown / 1e6)} MB more, list ${Math.round(describing - listing)} ms, 5,000 described ${Math.round(ended - describing)} ms`;
  });
}

await close(handle);
await close(reader);
await check("no secret was told, and no failure was lost", async () => {
  const secrets = Object.entries(passwords).flatMap(([user, password]) => [password, btoa(`${user}:${password}`)]);
  equal(
    secrets.some((secret) => seen.some((text) => text.includes(secret))),
    false,
  );
  equal(unhandled.map(String), []);
});
finish();
