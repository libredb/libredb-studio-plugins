/**
 * The live script's part on Google Cloud, ended while a statement runs. Nobody else would take away its tables or stop
 * what it began, so every end but the last does: a signal, the time that runs out, and the script's own sudden end.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeSpanner, startSpanner, stopServers, table } from "../helpers/fake-spanner";
import { LEFT } from "../live/made";

const KEY = "made-up-key-0123456789";
const BOUND_MS = 60_000;
const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  stopServers();
});

/** A server that goes on with the statement `held` matches until it is stopped, and does every other one at once. */
async function serverHolding(held: RegExp): Promise<FakeSpanner> {
  const fake: FakeSpanner = await startSpanner({
    fate: (name, _, { request }) => {
      const change = name === "GetOperation" ? fake.changes.get(request.name) : undefined;
      if (change !== undefined && !held.test(change.statement)) change.done = true;
      return undefined;
    },
    answer: (sql) => {
      if (/database_dialect/i.test(sql)) return table({ v: "STRING" }, [["GOOGLE_STANDARD_SQL"]]);
      if (held.test(sql)) return ["hold"];
      return /information_schema\.tables/.test(sql) ? table({ n: "INT64" }, [["0"]]) : undefined;
    },
  });
  return fake;
}

/** Every text in every file below `directory`. */
const written = (directory: string): string =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"))
    .join("\n");

/** The tables that stand after every change of the schema that was made. */
function tablesOf(fake: FakeSpanner): string[] {
  const tables = new Set<string>();
  for (const { statement, done, error } of fake.changes.values()) {
    const [, verb, name] = /^(CREATE|DROP) TABLE (?:IF EXISTS )?(\w+)/.exec(statement) ?? [];
    if (!done || error !== null || name === undefined) continue;
    if (verb === "CREATE") tables.add(name);
    else tables.delete(name);
  }
  return [...tables];
}

async function begun(held: RegExp, ms = BOUND_MS) {
  const fake = await serverHolding(held);
  const temporary = mkdtempSync(join(tmpdir(), "spanner-ending-"));
  cleanups.push(() => rmSync(temporary, { recursive: true, force: true }));
  // The test runner has every process below it end with the one above it; a script started by hand has not.
  const { BUN_FEATURE_FLAG_NO_ORPHANS: _runners, ...environment } = process.env;
  // A process group of its own, so the test can end it as a terminal does.
  const script = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../helpers/service-part.ts"), String(fake.port), String(ms), KEY],
    { env: { ...environment, TMPDIR: temporary }, stdout: "pipe", stderr: "pipe", detached: true },
  );
  cleanups.push(() => script.kill("SIGKILL"));
  const said = Promise.all([new Response(script.stdout).text(), new Response(script.stderr).text()]);
  const holds = (): boolean =>
    fake.received.some(({ request }) => held.test(request.sql ?? request.statements?.[0] ?? ""));
  // oxlint-disable-next-line no-await-in-loop -- one look after the other.
  while (!holds() && script.exitCode === null) await Bun.sleep(5);
  expect(written(temporary)).not.toContain(KEY);
  return { fake, temporary, script, said, signal: (name: NodeJS.Signals) => process.kill(-script.pid, name) };
}

// Windows has no signals: it ends the process they are sent to at once, and it has no process groups to send one to.
const signalled = test.skipIf(process.platform === "win32");
const NO_SIGNALS = "(not on Windows, which delivers no signal to a process)";

const QUERY = /MOD\(a\*b,7\)/;
const WRITE = /^INSERT/;
const CHANGE = /^CREATE TABLE libredb_live_r/;

signalled.each([
  ["SIGINT", "a query", QUERY],
  ["SIGINT", "a write", WRITE],
  ["SIGINT", "a change of the schema", CHANGE],
  ["SIGTERM", "a query", QUERY],
] as const)(
  `%s in %s stops it, drops the tables and closes the connection ${NO_SIGNALS}`,
  async (signal, _, held) => {
    const it = await begun(held);
    it.signal(signal);
    const exitCode = await it.script.exited;
    const [out, err] = await it.said;
    expect({ exitCode, err, tables: tablesOf(it.fake), sessions: it.fake.sessions.size, open: it.fake.open }).toEqual({
      exitCode: 130,
      err: "",
      tables: [],
      sessions: 0,
      open: 0,
    });
    expect([...it.fake.changes.values()].filter(({ done }) => !done)).toEqual([]);
    expect(it.fake.written.filter((sql) => held.test(sql))).toEqual([]);
    expect(readdirSync(it.temporary)).toEqual([]);
    expect(out).toEndWith("ended: what ran was stopped, the tables are dropped and the connection is closed\n");
  },
  BOUND_MS,
);

test(
  "the time that runs out ends the checks in the same way",
  async () => {
    const it = await begun(QUERY, 3_000);
    expect(await it.script.exited).toBe(1);
    expect({ tables: tablesOf(it.fake), sessions: it.fake.sessions.size }).toEqual({ tables: [], sessions: 0 });
    expect((await it.said)[0]).toContain("The checks did not end within 3 s and are ended");
  },
  BOUND_MS,
);

signalled(
  `a second Ctrl-C ends at once and says what to drop ${NO_SIGNALS}`,
  async () => {
    // The drop never ends either, so the first signal alone would wait.
    const it = await begun(/^DROP TABLE|MOD\(a\*b,7\)/);
    it.signal("SIGINT");
    while (![...it.fake.changes.values()].some(({ statement }) => statement.startsWith("DROP TABLE"))) {
      // oxlint-disable-next-line no-await-in-loop -- one look after the other.
      await Bun.sleep(5);
    }
    const from = performance.now();
    it.signal("SIGINT");
    expect(await it.script.exited).toBe(130);
    expect(performance.now() - from).toBeLessThan(2_000);
    expect((await it.said)[0]).toEndWith(`${LEFT}\n`);
    expect(readdirSync(it.temporary)).toEqual([]);
  },
  BOUND_MS,
);

test(
  "checks whose script is gone without a word take their tables away too",
  async () => {
    const it = await begun(QUERY);
    expect(tablesOf(it.fake)).toHaveLength(2);
    it.script.kill("SIGKILL");
    // oxlint-disable-next-line no-await-in-loop -- one look after the other.
    while (tablesOf(it.fake).length > 0 || it.fake.sessions.size > 0) await Bun.sleep(20);
    expect(written(it.temporary)).not.toContain(KEY);
  },
  BOUND_MS,
);
