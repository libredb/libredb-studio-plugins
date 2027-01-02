/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. Of the package it imports nothing but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (cratedb-live.ts writes it) with the bundle's path and the server. It prints one line
 * for each check, never a password, and exits with 1 when one failed. What a stopped statement came to is read from
 * the server itself, over a connection with 20 ms each way, never from what the package says.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  /** A server whose users have passwords, or two nodes of which one is stopped. */
  readonly part: "server" | "pair";
  readonly version: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** How often each kind of statement is stopped in each order. */
  readonly stops: number;
  /** A statement of each kind: those a read-only connection sends, and the others. */
  readonly reads: readonly string[];
  readonly others: readonly string[];
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for the password in. */
const seen: string[] = [];
let [passed, failed] = [0, 0];

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (signal: AbortSignal = AbortSignal.timeout(120_000), ms = 120_000) => ({
  deadline: Date.now() + ms,
  signal,
  env: { get: () => undefined },
  socketEgress,
});

async function open({
  port = input.port,
  refuseWrites = false,
  user = input.user,
  password = input.password,
} = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "cratedb",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, user, password },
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
    const said = await work();
    passed += 1;
    console.log(`ok    ${name}${typeof said === "string" ? `: ${said}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

async function refusal(work: Promise<unknown>): Promise<Loose> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Loose,
  );
  if (error === undefined) throw new Error("nothing was refused");
  seen.push(JSON.stringify([error.message, error.stack, String(error.cause)]));
  return error.cause ?? error;
}

const LIMIT = { maxRows: 10_000, maxBytes: 1_048_576, measure: (row: unknown[]) => JSON.stringify(row).length };

async function run(
  handle: Loose,
  statement: string,
  page: object = { unlimited: true },
  { plan = false, runId = undefined as string | undefined, ctx = context() } = {},
): Promise<Loose> {
  const answer = await impl.console.execute(handle, { statement, page, plan, runId }, ctx);
  const [result] = answer.results;
  const rows: unknown[][] = [];
  let [count, done] = [0, false];
  while (!done) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
    const batch = await result.next(LIMIT);
    count += batch.rows.length;
    if (rows.length < 1_000) rows.push(...batch.rows);
    done = batch.done;
  }
  const end = await result.close();
  if (count < 1_000) seen.push(JSON.stringify([rows, answer.warnings]));
  return { columns: result.columns, rows, count, end, affected: result.rowCount, warnings: answer.warnings };
}

/** One statement of the check itself, as the superuser unless told otherwise, to look at what the package left behind. */
async function ask(stmt: string, who = "crate:"): Promise<unknown[][]> {
  const response = await fetch(`http://127.0.0.1:${input.port}/_sql`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Basic ${btoa(who)}` },
    body: JSON.stringify({ stmt }),
  });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${stmt} answered ${text.slice(0, 300)}`);
  return (JSON.parse(text) as { rows?: unknown[][] }).rows ?? [];
}

/** A way to the server on which every byte takes `ms` longer, in both directions. */
async function distant(ms: number): Promise<{ readonly port: number; close(): void }> {
  const sockets = new Set<Socket>();
  const later = (from: Socket, to: Socket): void => {
    from.on("data", (bytes) => {
      setTimeout(() => {
        if (to.destroyed) return;
        if (!to.write(bytes)) from.pause();
      }, ms);
    });
    to.on("drain", () => from.resume());
    from.on("close", () => setTimeout(() => to.destroy(), ms));
    from.on("error", () => undefined);
  };
  const server = createServer((near) => {
    const far = connect(input.port, "127.0.0.1");
    sockets.add(near).add(far);
    later(near, far);
    later(far, near);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

console.log(`\n== CrateDB ${input.version}, ${input.part}, ${runtime}`);
const handle = await open();
const guarded = await open({ refuseWrites: true });

/** Everything a statement of the editor could have changed, as one text. */
async function state(): Promise<string> {
  const parts: string[] = [];
  for (const query of [
    // Counts each change of a schema, a setting, a user, a right, a function, a view and a repository.
    "select cluster_state_version from sys.nodes",
    "select table_name, partition_ident, id, seq_no_stats['max_seq_no'] from sys.shards order by 1, 2, 3",
    "select settings from sys.cluster",
    "select id, acknowledged from sys.node_checks order by id",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, on a small server.
    parts.push(JSON.stringify(await ask(query)));
  }
  return parts.join("\n");
}

const NOT_RUN = ["refused-before-send", "query", "permission"];

async function server(): Promise<void> {
  await check("health and the cautions", async () => {
    const health = await impl.health(handle, context());
    must(health.description === `CrateDB ${input.version}`, health.description);
    equal((await impl.testConnection.check(handle, context())).cautions, []);
  });
  await check("a wrong password is refused", async () => {
    const { kind, message } = await refusal(open({ password: `${input.password}x` }));
    equal([kind, message], ["authentication", "The server refused the user name or the password."]);
  });

  await check("every type arrives as the server holds it", async () => {
    const { columns, rows } = await run(handle, "select * from ty order by id desc");
    const cell = (row: number, name: string) => rows[row]?.[columns.findIndex((each: Loose) => each.name === name)];
    const first: Readonly<Record<string, unknown>> = {
      id: "9007199254740993",
      ig: { zz: "free" },
      arr: [{ q: 1 }, { q: 2 }],
      gp: [1.5, 2.5],
      fv: [1, 2, 3],
      b: "B'1010'",
      c: "ab ",
      ts: "2024-02-29T12:34:56.789Z",
      gen: "2024-02-29T00:00:00.000Z",
      num: "12345.67890",
      ip: "10.0.0.1",
      ck: 1,
      tz: "2024-02-29T12:34:56.000",
      nn: `it's "x"`,
      r: 1.1,
      dp: 0.1,
      sm: 3,
      bo: true,
      li: [1, "9007199254740993"],
      tl: ["2024-02-29T00:00:00.000Z"],
    };
    equal(Object.fromEntries(Object.keys(first).map((name) => [name, cell(0, name)])), first);
    const d = cell(0, "d") as Loose;
    equal([d.a, d.n, d.big], [1, { x: "y" }, "9007199254740993"]);
    equal(
      [cell(1, "r"), cell(1, "dp"), cell(1, "nn"), cell(1, "ts")],
      ["NaN", "Infinity", "", "0001-01-01T00:00:00.000Z"],
    );
    equal(columns.find(({ name }: Loose) => name === "tl").type, "timestamp with time zone_array");
  });

  await check("no more rows than were asked for, a plan, and the line and column of a fault", async () => {
    const some = await run(handle, "select g from generate_series(1, 5000) as t(g)", { limit: 3, offset: 0 });
    equal([some.rows, some.end.rowCount], [[[1], [2], [3]], undefined]);
    must((await run(handle, "select * from edits", undefined, { plan: true })).count > 0, "no plan");
    const text = "-- a note\nselect '\u{1f600}' ,\n '\u{1f600}' , from edits";
    const { position, message } = await refusal(run(handle, text));
    equal([position, message.startsWith("Line 3, column 9: ")], [text.indexOf("from") + 1, true]);
  });

  await check("a statement without rows says what it did", async () => {
    const said = async (text: string) => {
      const { end, warnings } = await run(handle, text);
      return [end?.rowCount, warnings.map(({ message }: Loose) => message.slice(0, 28))];
    };
    equal(await said("create table made (d int, v int) partitioned by (d) with (number_of_replicas = 0)"), [
      undefined,
      ["The statement was carried out"].map((text) => text.slice(0, 28)),
    ]);
    const { warnings } = await run(handle, "insert into made values (1, 1), (2, 2)");
    must(warnings[0]?.message.startsWith("A table shows its changes"), JSON.stringify(warnings));
    const whole = await run(handle, "delete from made where d = 1");
    must(whole.warnings[0]?.message.includes("does not say how many rows"), JSON.stringify(whole.warnings));
    const once = await run(handle, "set session search_path = 'odd'");
    must(once.warnings[0]?.message.includes("for this request alone"), JSON.stringify(once.warnings));
    equal((await run(handle, "select current_schema as s")).rows, [["doc"]]);
    await run(handle, "drop table made");
  });

  await check("an edit of a cell, as the grid writes it, is there for the read behind it", async () => {
    // By another column than the key, since a row read by its whole key is shown as it is at once.
    for (const table of ["edits", "doc.edits", '"doc"."edits"']) {
      for (const text of ["it's new", "b"]) {
        const value = `'${text.replaceAll("'", "''")}'`;
        // oxlint-disable no-await-in-loop -- each edit is read before the next one.
        const edit = `UPDATE ${table} SET "v" = ${value} WHERE "id" = '9007199254740993'`;
        const { affected, warnings } = await run(handle, edit);
        equal([affected, warnings], [1, []]);
        equal((await run(handle, "select v from edits where n = 2")).rows, [[text]]);
        // oxlint-enable no-await-in-loop
      }
    }
    const { warnings } = await run(handle, "update edits set v = 'b' where id = 9007199254740993");
    must(warnings[0]?.message.startsWith("A table shows its changes"), JSON.stringify(warnings));
  });

  await check("a million rows are read in little memory", async () => {
    globalThis.gc?.();
    const before = process.memoryUsage().rss;
    let most = before;
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss)), 20);
    const started = performance.now();
    const { count, end } = await run(
      handle,
      "select g, 'some text of a row' as t, g * 0.5 as d from generate_series(1, 1000000) as t(g)",
    );
    clearInterval(watch);
    equal([count, end], [1_000_000, { rowCount: 1_000_000 }]);
    return `${Math.round(performance.now() - started)} ms, ${Math.round((most - before) / 1_048_576)} MiB more at most`;
  });

  await check("the tree: schemas, counts, lists, columns and sources", async () => {
    const tree = async (request: object) => impl.objects.tree(handle, request, context());
    const { containers } = await tree({ action: "containers" });
    equal(
      containers.filter(({ isSessionDefault }: Loose) => isSessionDefault).map(({ name }: Loose) => name),
      ["doc"],
    );
    equal((await tree({ action: "count", container: ["doc"] })).counts, {
      table: { count: 5 },
      view: { count: 2 },
      foreign_table: { count: 1 },
    });
    const { detail } = await tree({ action: "describe", path: ["MySchema", "UPPER"], kind: "table" });
    equal(
      detail.columns.map(({ name, isPrimary }: Loose) => [name, isPrimary]),
      [
        ["Col Umn", true],
        ["select", false],
        ['a"b', false],
        ["é漢", false],
      ],
    );
    for (const { name } of containers) {
      for (const kind of ["table", "view", "foreign_table"]) {
        // oxlint-disable no-await-in-loop -- one object after the other.
        const { objects } = await tree({ action: "list", container: [name], kind });
        for (const { path } of objects) {
          const { parts } = await impl.objects.source(handle, { path, kind }, context());
          // The server writes no statement for its own tables, for blobs and for a closed table.
          const hasNone = ["sys", "pg_catalog", "information_schema", "blob"].includes(name) || path[1] === "shut";
          must(hasNone || typeof parts[0].text === "string", `${path}: ${JSON.stringify(parts)}`);
        }
        // oxlint-enable no-await-in-loop
      }
    }
  });

  await check(
    `a read-only connection runs reads and changes nothing, over ${input.reads.length + input.others.length} kinds`,
    async () => {
      const before = await state();
      const ran: string[] = [];
      for (const kind of [...input.reads, ...input.others]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other, so a change names its statement.
        const error = await run(guarded, kind).then(
          () => undefined,
          (thrown: Loose) => thrown.cause as Loose,
        );
        if (error === undefined || error.kind !== "refused-before-send") ran.push(kind);
        must(error === undefined || NOT_RUN.includes(error.kind), `${kind}: ${error?.message}`);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        must((await state()) === before, `${kind} changed something`);
      }
      equal(ran, input.reads);
    },
  );

  await run(handle, "create table big (id bigint, v text) clustered into 4 shards with (number_of_replicas = 0)");
  await run(handle, "insert into big select g, 'row number ' || g from generate_series(1, 400000) as t(g)");
  await run(handle, "refresh table big");

  await check("the panels", async () => {
    const panel = async (request: object) => impl.monitoring.panel(handle, request, context());
    const { overview } = await panel({ panel: "overview" });
    equal([overview.version, overview.metrics.length], [input.version, 8]);
    must(overview.tableCount >= 12 && overview.databaseSizeBytes > 0, "figures are missing");
    must((await panel({ panel: "tables" })).tables[0].tableName === "big", "the largest table is another one");
    const slow = run(handle, JOIN, undefined, { runId: "slow" });
    slow.catch(() => undefined);
    await pause(400);
    const { activeSessions } = await panel({ panel: "activeSessions", limit: 50 });
    equal(
      activeSessions.map(({ query }: Loose) => query),
      [JOIN],
    );
    equal(await impl.console.cancel(handle, { runId: "slow" }, context()), { cancelled: true });
    await refusal(slow);
  });

  await check("a cancel of the superuser leaves another user's statement with the same comment alone", async () => {
    const superuser = await open({ user: "crate", password: "" });
    const own = refusal(run(superuser, JOIN, undefined, { runId: "own" }));
    await pause(500);
    const [[text] = []] = await ask("select stmt from sys.jobs where stmt like '/* libredb-%'");
    must(String(text).endsWith(JOIN), `it runs ${JSON.stringify(text)}`);
    const other = ask(String(text), `${input.user}:${input.password}`).then(
      () => "answered",
      (error: Error) => error.message,
    );
    await pause(500);
    equal(await impl.console.cancel(superuser, { runId: "own" }, context()), { cancelled: true });
    equal((await own).message, "The server ended the statement.");
    const left = await ask("select id, username from sys.jobs where stmt like '/* libredb-%'");
    equal(
      left.map(([, user]) => user),
      [input.user],
    );
    await ask(`kill '${String(left[0]?.[0])}'`);
    must((await other).includes("JobKilledException"), await other);
    await impl.close(superuser, context());
  });

  await check("a write the server's own limit ends says that rows it had stored stay", async () => {
    await ask(`alter user ${input.user} set (statement_timeout = '500ms')`);
    const limited = await open();
    const { kind, message } = await refusal(run(limited, STOPPED["an UPDATE"]?.[0] ?? ""));
    await ask(`alter user ${input.user} reset statement_timeout`);
    await impl.close(limited, context());
    equal(
      [kind, message],
      ["timeout", "The server ended the statement at its own time limit. Rows it had stored by then stay."],
    );
  });

  const far = await distant(20);
  const distantSession = await open({ port: far.port });
  const distantGuarded = await open({ port: far.port, refuseWrites: true });
  for (const [name, [statement, isRead]] of Object.entries(STOPPED)) {
    // oxlint-disable-next-line no-await-in-loop -- one kind after the other, on a server of 2 CPUs.
    await check(`${name}, stopped with 20 ms each way`, async () => {
      const outcomes: Record<string, number> = {};
      for (const order of ORDERS) {
        for (let each = 0; each < input.stops; each += 1) {
          const wait = [300, 0, 30, 60, 150, 800][each % 6] as number;
          const session = isRead && each % 2 === 1 ? distantGuarded : distantSession;
          // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
          const outcome = await stopOnce(session, statement, order, wait).catch((error: Error) => {
            throw new Error(`${order}, ${wait} ms after the start: ${error.message}`);
          });
          outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        }
      }
      return Object.entries(outcomes)
        .map(([outcome, count]) => `${count} ${outcome}`)
        .join(", ");
    });
  }
  await check("a statement out of time is ended inside its call", async () => {
    const error = await refusal(run(distantSession, JOIN, undefined, { ctx: context(undefined, 5_000) }));
    equal([error.kind, error.message.includes("the server ended it")], ["timeout", true]);
    equal(await running(), 0);
  });
  await impl.close(distantSession, context());
  await impl.close(distantGuarded, context());
  far.close();
  await ask("drop table big");
}

/** A join that takes minutes, and writes of as long. */
const JOIN = "select count(*) from big a, big b where a.v || b.v = 'x'";
const STOPPED: Readonly<Record<string, readonly [statement: string, isRead: boolean]>> = {
  "a join": [JOIN, true],
  "an INSERT": ["insert into big (id, v) select a.id, b.v from big a, generate_series(1, 200) as b(v)", false],
  "an UPDATE": ["update big set v = v || 'x'", false],
};
const ORDERS = ["cancel alone", "abort, then cancel", "cancel, then abort", "abort alone"] as const;

/** How many statements of the editor run on the server. */
const running = async (): Promise<unknown> =>
  (await ask("select count(*) from sys.jobs where stmt like '/* libredb-%'"))[0]?.[0];

async function stopOnce(
  session: Loose,
  statement: string,
  order: (typeof ORDERS)[number],
  wait: number,
): Promise<string> {
  const [controller, runId] = [new AbortController(), `stop-${Math.random()}`];
  const ran = run(session, statement, undefined, { runId, ctx: context(controller.signal) }).then(
    () => undefined,
    (thrown: Loose) => (thrown.cause ?? thrown) as Loose,
  );
  await pause(wait);
  const cancel = async (): Promise<boolean> =>
    (await impl.console.cancel(session, { runId }, context(undefined, 12_000))).cancelled;
  let told: Promise<boolean> | undefined;
  if (order === "abort, then cancel") controller.abort();
  if (order !== "abort alone") told = cancel();
  if (order === "cancel, then abort" || order === "abort alone") controller.abort();
  const started = performance.now();
  const [error, cancelled] = await Promise.all([ran, told]);
  const took = performance.now() - started;
  must(took < 10_500, `it took ${Math.round(took)} ms`);
  equal(await running(), 0);
  if (error === undefined) {
    must(cancelled !== true, "the statement answered, and the cancel said that it ended it");
    return "finished";
  }
  equal([error.kind, cancelled !== false], ["cancelled", true]);
  must(
    /^The (?:server ended the statement|statement was cancelled before it was sent)/.test(error.message),
    error.message,
  );
  return error.message.includes("Nothing was run") ? "never sent" : "ended";
}

/** Two nodes, of which the second is stopped. */
async function pair(): Promise<void> {
  const noticed = (warnings: Loose, start: string): string =>
    warnings.map(({ message }: Loose) => message).find((message: string) => message.startsWith(start)) ?? "";
  await check("a read that leaves out rows says so, and names the table with partitions alone", async () => {
    const { rows, warnings } = await run(guarded, "select count(*) as n from pt");
    must((rows[0]?.[0] as number) < 300, `all ${JSON.stringify(rows)} rows are there`);
    const notice = noticed(warnings, "Shards of these partitioned tables are not available");
    must(/: doc\.pt \(\d shards?\)\.$/.test(notice), notice || "no notice");
  });
  await check("a read of another table fails, and says which part is away", async () => {
    const { kind, message } = await refusal(run(guarded, "select count(*) from s"));
    equal([kind, message.startsWith("A part of this table is not available now: ")], ["database", true]);
  });
  await check("a write that stored less says so", async () => {
    const started = performance.now();
    const { warnings } = await run(handle, "insert into s select g, 'x' from generate_series(2001, 2008) as t(g)");
    const notice = noticed(warnings, "Shards of these tables are not available");
    must(notice.includes("doc.d (") && notice.includes(" and more. Compare"), notice || "no notice");
    return `after ${Math.round((performance.now() - started) / 1_000)} s`;
  });
  await check("a change that goes by a read of such a table says so", async () => {
    // A table of the node that is left, so that the change itself can be carried out.
    await ask("create table whole (id int primary key, n int) clustered into 1 shards with (number_of_replicas = 0)");
    await ask("insert into whole (id) select g from generate_series(1, 300) as t(g)");
    await ask("refresh table whole");
    for (const statement of [
      "update whole set n = 1 where id in (select v from pt)",
      "delete from whole where id not in (select v from pt)",
      "create table of_rest as select * from pt",
      "values ((select count(*) from pt))",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { warnings } = await run(handle, statement);
      const notice = noticed(warnings, "Shards of these partitioned tables are not available");
      must(/: doc\.pt \(\d shards?\)\.$/.test(notice), `${statement}: ${JSON.stringify(warnings)}`);
    }
    for (const table of ["whole", "of_rest"]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await ask(`drop table ${table}`);
    }
  });
  await check("an UPDATE and a DELETE of every row fail", async () => {
    for (const statement of ["update u set v = 'z'", "delete from d where v = 'v'"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { kind } = await refusal(run(handle, statement));
      equal(kind, "database");
    }
  });
  await check("Missing shards are in the overview", async () => {
    const { overview } = await impl.monitoring.panel(handle, { panel: "overview" }, context());
    const missing = overview.metrics.find(({ id }: Loose) => id === "missing-shards");
    must(missing.value > 0 && missing.status === "warning", JSON.stringify(missing));
  });
}

await (input.part === "pair" ? pair() : server());
await impl.close(handle, context());
await impl.close(guarded, context());
if (input.password !== "") {
  await check("the password is in no answer and no refusal", async () => {
    const all = seen.join("\n");
    must(!all.includes(input.password), "the password is there");
    must(!all.includes(btoa(`${input.user}:${input.password}`)), "its Basic form is there");
  });
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
