/**
 * How the databases open in one process share its memory (src/memory.ts), on real databases: tests/unit/memory.test.ts
 * holds the arithmetic. Most cases stand in a server of 576 MiB, whose databases share 128.
 */
import { DuckDBConnection } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { type DuckDBClient, type DuckDBOpenOptions, MEMORY_TARGET, openDuckDBClient } from "../../src/driver";
import { SharedMemory } from "../../src/memory";
import { NPM_DRIVER, opened, query, refusalOf, rejection } from "../helpers/served";

const MIB = 2 ** 20;
const EDITOR: DuckDBOpenOptions = { readOnly: false };

/** A result large enough to be still read after its first part, so that its database stays at work. */
const LARGE = "SELECT i FROM range(50000000) r(i)";

let root = "";
let clients: DuckDBClient[] = [];

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "duckdb-shared-memory-"));
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients = [];
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The memory of a server of `mib`, whose databases keep their part for `idleMs` once their work is over. */
const server = (mib: number, idleMs = 0) => new SharedMemory(mib * MIB, idleMs);

/** Longer than a test runs. */
const A_WHILE_MS = 60_000;

async function open(file: string, memory: SharedMemory, options = EDITOR): Promise<DuckDBClient> {
  const client = await openDuckDBClient(file, options, NPM_DRIVER, memory);
  clients.push(client);
  return client;
}

/** What `sql`, one value, answers on the connection that sets the memory, which counts as no work of the database. */
async function asked(client: DuckDBClient, sql: string): Promise<unknown> {
  const { connections } = client as unknown as { connections: Promise<{ readonly settings: DuckDBConnection }> };
  const [[value]] = await (await (await connections).settings.run(sql)).getRowsJson();
  return value;
}

const limitOf = (client: DuckDBClient) => asked(client, "SELECT current_setting('memory_limit')");

/** Settles once every database whose work ended has given way, and the budget is divided for it. */
async function idle(memory: SharedMemory): Promise<void> {
  await Bun.sleep(5);
  await memory.settled();
}

const valueOf = async (client: DuckDBClient, sql: string) => Object.values((await client.run(sql)).rows[0]!)[0];

/** The mebibytes that the database of `client` holds. */
const heldBy = async (client: DuckDBClient) =>
  Number(await asked(client, "SELECT sum(memory_usage_bytes)::DOUBLE FROM duckdb_memory()")) / MIB;

/** A database that stays at work until the test ends, so that every other one that is idle gives way. */
async function another(memory: SharedMemory): Promise<DuckDBClient> {
  const client = await open(MEMORY_TARGET, memory);
  await client.start(LARGE, { mayStop: true }).firstPart();
  return client;
}

describe("the databases of a server", () => {
  test("are opened with the whole of the shared memory, the threads it has work for, a small read-ahead and an allocator that gives back", async () => {
    const only = await open(MEMORY_TARGET, server(576));
    const threads = Math.min(4, availableParallelism());
    // From the open on, and not only from the first statement.
    expect(await limitOf(only)).toBe("128.0 MiB");

    expect(
      (
        await only.run(
          "SELECT current_setting('memory_limit') AS memory, current_setting('threads') AS threads, current_setting('async_threads') AS waiting, current_setting('streaming_buffer_size') AS ahead, current_setting('allocator_bulk_deallocation_flush_threshold') AS given_back",
        )
      ).rows,
    ).toEqual([
      {
        memory: "128.0 MiB",
        threads: `${threads}`,
        waiting: `${4 * threads}`,
        ahead: "1.0 MiB",
        given_back: "16.0 MiB",
      },
    ]);
  });

  test("have half each while two are at work, and the whole again when the other one is idle", async () => {
    const memory = server(576);
    const first = await open(MEMORY_TARGET, memory);
    const second = await open(path.join(root, "half.duckdb"), memory);
    const reading = first.start(LARGE, { mayStop: true });
    await reading.firstPart();

    expect(await valueOf(second, "SELECT current_setting('memory_limit')")).toBe("64.0 MiB");
    expect(await limitOf(first)).toBe("64.0 MiB");

    await reading.close();
    await idle(memory);
    expect(await valueOf(second, "SELECT current_setting('memory_limit')")).toBe("128.0 MiB");
    expect(await limitOf(first)).toBe("1.0 MiB");
  });

  test("each have the whole where they are used right after one another", async () => {
    // With the times of a server: each of them was used less than a second before the next one.
    const memory = new SharedMemory(576 * MIB);
    for (let index = 0; index < 12; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other is what is tested.
      const used = await open(path.join(root, `after-${index}.duckdb`), memory);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await used.run("SELECT count(DISTINCT md5(i::VARCHAR)) FROM range(100000) r(i)");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await limitOf(used)).toBe("128.0 MiB");
    }
  });

  test("count once where sessions write the same file, and once more for the agent that reads it", async () => {
    const memory = server(576);
    const file = path.join(root, "one.duckdb");
    const first = await open(file, memory);
    const second = await open(file, memory);
    const reading = first.start(LARGE, { mayStop: true });
    await reading.firstPart();
    expect(await valueOf(second, "SELECT current_setting('memory_limit')")).toBe("128.0 MiB");
    await reading.close();
  });

  test.each([
    ["once another begins to work", A_WHILE_MS, another],
    ["once a moment has passed since their last statement", 200, () => Bun.sleep(250)],
  ])("give back what they cached of their file %s", async (when, idleMs, passes) => {
    const memory = server(576, idleMs);
    const cached = await open(path.join(root, `cached ${when}.duckdb`), memory);
    await cached.run("CREATE TABLE t AS SELECT i, md5(i::VARCHAR) AS v FROM range(500000) r(i)");
    await cached.run("CHECKPOINT");
    await cached.run("SELECT count(DISTINCT v) FROM t");
    expect(await heldBy(cached)).toBeGreaterThan(5);

    await passes(memory);
    await memory.settled();

    expect(await limitOf(cached)).toBe("1.0 MiB");
    expect(await heldBy(cached)).toBeLessThanOrEqual(1);
  });

  test("keep their in-memory tables while they are idle", async () => {
    const memory = server(576);
    const tables = await open(MEMORY_TARGET, memory);
    await tables.run("CREATE TABLE t AS SELECT i, md5(i::VARCHAR) AS v FROM range(500000) r(i)");
    await idle(memory);
    const other = await open(MEMORY_TARGET, memory);
    await other.run("SELECT 1");

    expect(await heldBy(tables)).toBeGreaterThan(10);
    expect(Number.parseFloat(String(await limitOf(tables)))).toBeLessThan(64);
    // What it keeps is not given to the one at work.
    expect(Number.parseFloat(String(await limitOf(other)))).toBeLessThan(128);
    expect(await valueOf(tables, "SELECT count(DISTINCT v)::INTEGER FROM t")).toBe(500_000);
  });

  test("that cannot give their memory back keep it, and no statement fails for it", async () => {
    // Four databases share 16 MiB, and the index of an open transaction alone takes more than a part of that.
    const memory = server(128, A_WHILE_MS);
    const holding = await open(path.join(root, "holding.duckdb"), memory);
    await holding.run("CREATE TABLE t (id BIGINT PRIMARY KEY)");
    await holding.run("BEGIN");
    await holding.run("INSERT INTO t SELECT i FROM range(600000) r(i)");
    const [other] = [
      await open(MEMORY_TARGET, memory),
      await open(MEMORY_TARGET, memory),
      await open(MEMORY_TARGET, memory),
    ];

    expect(await valueOf(other, "SELECT count(DISTINCT i)::INTEGER FROM range(100000) r(i)")).toBe(100_000);

    expect(await limitOf(holding)).toBe("16.0 MiB");
    expect(Number.parseFloat(String(await limitOf(other)))).toBeLessThan(12);
    await holding.run("COMMIT");
    expect(await valueOf(holding, "SELECT count(*)::INTEGER FROM t")).toBe(600_000);
  });

  test("take a limit that a person sets until the memory is divided anew", async () => {
    const memory = server(576);
    const only = await open(MEMORY_TARGET, memory);
    await only.run("SET memory_limit = '10MiB'");
    expect(await valueOf(only, "SELECT current_setting('memory_limit')")).toBe("10.0 MiB");

    const other = await open(MEMORY_TARGET, memory);
    await other.run("SELECT 1");
    await idle(memory);

    expect(await valueOf(only, "SELECT current_setting('memory_limit')")).toBe("128.0 MiB");
  });
});

describe("closing a database", () => {
  test("that gave way writes its last changes into the file, which takes more than an idle one has", async () => {
    // Measured: 120,000 of these rows are written with 4 MiB, and are left in the log beside the file with 3.
    const memory = server(64);
    const file = path.join(root, "last.duckdb");
    const changed = await open(file, memory);
    await changed.run("CREATE TABLE t (id BIGINT, v VARCHAR)");
    await changed.run("INSERT INTO t SELECT i, md5(i::VARCHAR) || md5(i::VARCHAR) FROM range(120000) r(i)");
    await open(MEMORY_TARGET, memory);
    await open(MEMORY_TARGET, memory);
    const working = await open(MEMORY_TARGET, memory);
    await working.run("SELECT 1");
    await idle(memory);
    expect(await limitOf(changed)).toBe("3.0 MiB");
    expect(existsSync(`${file}.wal`)).toBe(true);

    await changed.close();

    expect(existsSync(`${file}.wal`)).toBe(false);
  });

  test("leaves its part to the ones that are open", async () => {
    // Of 32 MiB an in-memory database keeps an equal part, which is a third of it as long as the closed one counts.
    const memory = server(256);
    const tables = await open(MEMORY_TARGET, memory);
    await tables.run("CREATE TABLE t AS SELECT i, md5(i::VARCHAR) AS v FROM range(700000) r(i)");
    const closed = await open(MEMORY_TARGET, memory);
    await closed.run("SELECT 1");
    await closed.close();

    await another(memory);

    expect(await limitOf(tables)).toBe("17.0 MiB");
  });

  test("on one session leaves it to the others that write the file, and no longer at work", async () => {
    const memory = server(576);
    const file = path.join(root, "left.duckdb");
    const [left, stays] = [await open(file, memory), await open(file, memory)];
    await left.run("SELECT 1");
    await left.close();
    await idle(memory);

    await another(memory);

    expect(await limitOf(stays)).toBe("1.0 MiB");
  });

  test.each([
    ["one of its own statements", 0],
    ["another session's statement", 1],
  ])("waits for what is asked on its connection as %s fails, which is told that failure alone", async (_who, index) => {
    const memory = server(576);
    const file = path.join(root, `asked-${index}.duckdb`);
    const sessions = [await open(file, memory), await open(file, memory)];
    const [closing] = sessions;
    await closing!.run("SELECT 1");
    const asking = new Map<DuckDBConnection, number>();
    const closedWhileAsked: number[] = [];
    let closed: Promise<void> | undefined;
    const { run, disconnectSync } = DuckDBConnection.prototype;
    const runs = spyOn(DuckDBConnection.prototype, "run").mockImplementation(async function (
      this: DuckDBConnection,
      sql,
    ) {
      asking.set(this, (asking.get(this) ?? 0) + 1);
      closed ??= closing!.close();
      try {
        return await run.call(this, sql);
      } finally {
        asking.set(this, asking.get(this)! - 1);
      }
    });
    const closes = spyOn(DuckDBConnection.prototype, "disconnectSync").mockImplementation(function (
      this: DuckDBConnection,
    ) {
      closedWhileAsked.push(asking.get(this) ?? 0);
      disconnectSync.call(this);
    });
    let failure: unknown;
    try {
      failure = await rejection(sessions[index]!.run("SELECT nope"));
      await closed;
    } finally {
      runs.mockRestore();
      closes.mockRestore();
    }

    expect(closedWhileAsked).toEqual([0, 0]);
    expect(String(failure)).toStartWith("Error: Binder Error");
    expect(String(failure)).not.toContain("gave the database up");
  });
});

describe("opening a database", () => {
  test("whose log needs more memory than the server gives says so", async () => {
    // The log stays beside the file as after a crash: the close does not write it into the file. Its keys take more than
    // 8 MiB.
    const left = path.join(root, "crashed.duckdb");
    const { DuckDBInstance } = await NPM_DRIVER();
    const instance = await DuckDBInstance.create(left);
    const making = await instance.connect();
    await making.run("PRAGMA disable_checkpoint_on_shutdown");
    await making.run("CREATE TABLE t (id BIGINT PRIMARY KEY)");
    for (let from = 0; from < 600_000; from += 50_000) {
      // oxlint-disable-next-line no-await-in-loop -- each in a transaction of its own, which goes into the log.
      await making.run(`INSERT INTO t SELECT i FROM range(${from}, ${from + 50_000}) r(i)`);
    }
    making.closeSync();
    instance.closeSync();
    expect(existsSync(`${left}.wal`)).toBe(true);

    const failure = (await rejection(open(left, server(64)))) as Error;

    expect(failure.message).toStartWith(`Failed to open DuckDB database ${left}: `);
    expect(failure.message).toContain("This server gives its DuckDB databases 8 MB of memory together.");
    expect(failure.message).not.toContain("memory_limit");
  });

  test("lets go of the file where it fails after the engine has opened it", async () => {
    const file = path.join(root, "refused.duckdb");
    const refused = spyOn(DuckDBConnection.prototype, "run").mockRejectedValueOnce(new Error("no such setting"));
    try {
      await expect(open(file, server(576))).rejects.toThrow("no such setting");
    } finally {
      refused.mockRestore();
    }

    // DuckDB refuses another configuration for as long as anything of this process has the file open.
    const denied = await open(file, server(576), { readOnly: false, denyExternalAccess: true });
    expect(await valueOf(denied, "SELECT 1")).toBe(1);
  });

  test("whose file cannot be written shares it with no other session", async () => {
    const memory = server(576);
    const file = path.join(root, "unwritable.duckdb");
    await (await open(file, memory)).close();
    const options: DuckDBOpenOptions = { readOnly: false, unwritableFile: true };
    const [first, second] = [await open(file, memory, options), await open(file, memory, options)];

    await first.run("SET GLOBAL preserve_insertion_order = false");

    expect(await valueOf(second, "SELECT current_setting('preserve_insertion_order')")).toBe(true);
  });
});

test("a statement that needs more than there is says what the server gives, and never to raise the limit", async () => {
  const served = await opened(MEMORY_TARGET, { memory: server(128) });
  const sorted = "SELECT md5(i::VARCHAR) AS v FROM range(3000000) r(i) ORDER BY v";

  const failure = refusalOf(await rejection(query(served.provider, served.handle, `CREATE TABLE t AS ${sorted}`)));

  expect(failure.kind).toBe("database");
  expect(failure.message).toStartWith("Out of Memory Error: ");
  expect(failure.message).toEndWith(
    "This server gives its DuckDB databases 16 MB of memory together. A statement needs less of it after SET preserve_insertion_order = false or SET threads = 1. The operator makes room by giving Studio more memory, in a container by its limit.",
  );
  expect(failure.message).not.toContain("memory_limit");
  await served.session.disconnect();
});
