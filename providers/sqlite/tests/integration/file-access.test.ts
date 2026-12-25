/**
 * A session whose caller is denied file access (`policy.allowExternalFileAccess` false): it opens, reads and writes its
 * own database, and no statement of it reaches another file. Every case runs on each handle the package has: the child
 * process, a file with the worker off, and an in-memory database.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenPolicy } from "@libredb/provider-sdk/calls";
import { createNodeSQLiteDriver, type NodeDatabaseSyncConstructor } from "../../src/driver";
import {
  AGENT_STATEMENTS,
  answered,
  callContext,
  opened,
  openedWithSession,
  query,
  rejection,
} from "../helpers/served";

const DENIED: OpenPolicy = { ...AGENT_STATEMENTS, readOnly: false, allowExternalFileAccess: false };
const DENIED_AGENT: OpenPolicy = { ...AGENT_STATEMENTS, allowExternalFileAccess: false };
const REFUSAL = "This connection may reach no file but its own database";

let dir: string;
let other: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-access-"));
  other = join(dir, "other.db");
  const { provider, handle } = await opened(other);
  await query(provider, handle, "CREATE TABLE secret (v TEXT)");
  await query(provider, handle, "INSERT INTO secret VALUES ('other file')");
  await provider.close(handle, callContext());
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const HANDLES = [
  { name: "the child process", file: () => join(dir, `${crypto.randomUUID()}.db`), env: {} },
  {
    name: "a file in process",
    file: () => join(dir, `${crypto.randomUUID()}.db`),
    env: { LIBREDB_SQLITE_WORKER: "0" },
  },
  { name: "an in-memory database", file: () => ":memory:", env: {} },
];

for (const kind of HANDLES) {
  describe(`a caller denied file access, on ${kind.name}`, () => {
    test("reads and writes its own database, and maintains it", async () => {
      const { provider, handle } = await opened(kind.file(), { policy: DENIED, env: kind.env });
      try {
        await query(provider, handle, "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
        expect((await query(provider, handle, "INSERT INTO t (v) VALUES ('mine')")).rowCount).toBe(1);
        await query(provider, handle, "CREATE TEMP TABLE scratch AS SELECT * FROM t");
        await query(provider, handle, "VACUUM");
        await query(provider, handle, "ATTACH ':memory:' AS scratchpad");
        expect((await query(provider, handle, "SELECT v FROM t")).rows).toEqual([{ v: "mine" }]);
      } finally {
        await provider.close(handle, callContext());
      }
    });

    test("no statement reaches another file", async () => {
      const { provider, handle } = await opened(kind.file(), { policy: DENIED, env: kind.env });
      const written = join(dir, `written-${crypto.randomUUID()}.db`);
      const statements = [
        `ATTACH '${other}' AS o`,
        `ATTACH "${other}" AS o`,
        `ATTACH '${dir}/' || 'other.db' AS o`,
        `ATTACH 'file:${other}?mode=ro' AS o`,
        `ATTACH '${join(dir, "x")}/../other.db' AS o`,
        `ATTACH '${written}' AS o`,
        `VACUUM INTO '${written}'`,
        `VACUUM INTO '${dir}/' || 'written-expression.db'`,
        `PRAGMA temp_store_directory = '${dir}'`,
        `PRAGMA data_store_directory = '${dir}'`,
      ];
      try {
        for (const statement of statements) {
          expect(((await rejection(query(provider, handle, statement))) as Error).message, statement).toContain(
            REFUSAL,
          );
        }
        expect((await query(provider, handle, "PRAGMA database_list")).rows.map((row) => row.name)).toEqual(["main"]);
        expect(existsSync(written)).toBe(false);
        expect(existsSync(join(dir, "written-expression.db"))).toBe(false);
      } finally {
        await provider.close(handle, callContext());
      }
    });

    test("a caller with file access attaches another file as before", async () => {
      const { provider, handle } = await opened(kind.file(), { env: kind.env });
      try {
        await query(provider, handle, `ATTACH '${other}' AS o`);
        expect((await query(provider, handle, "SELECT v FROM o.secret")).rows).toEqual([{ v: "other file" }]);
      } finally {
        await provider.close(handle, callContext());
      }
    });
  });
}

describe("a caller denied file access", () => {
  test("stays confined on the child that replaces a killed one", async () => {
    const { provider, handle, session } = await openedWithSession(join(dir, "restarted.db"), { policy: DENIED });
    try {
      session.worker?.terminate();
      const refused = (await rejection(query(provider, handle, `ATTACH '${other}' AS o`))) as Error;
      expect(refused.message).toContain(REFUSAL);
    } finally {
      await provider.close(handle, callContext());
    }
  });

  test("is confined under the agent read-only profile too", async () => {
    const { provider, handle } = await opened(other, { policy: DENIED_AGENT });
    const readOnly = (statement: string) =>
      provider.console.execute(
        handle,
        { statement, page: { unlimited: true }, readOnly: { budget: { maxRows: 10, maxBytes: 4096 } } },
        callContext(),
      );
    try {
      expect((await answered(await readOnly("SELECT v FROM secret"))).rows).toEqual([{ v: "other file" }]);
      const refused = (await rejection(readOnly(`ATTACH '${join(dir, "restarted.db")}' AS o`))) as Error;
      expect(refused.message).toContain(REFUSAL);
    } finally {
      await provider.close(handle, callContext());
    }
  });

  test("is refused, and its handle closed, on a runtime whose node:sqlite cannot confine it", () => {
    let closed = 0;
    const Driver = createNodeSQLiteDriver(
      class {
        isTransaction = false;
        exec() {}
        prepare() {
          return null as never;
        }
        close() {
          closed += 1;
        }
      } as unknown as NodeDatabaseSyncConstructor,
    );
    expect(() => new Driver(":memory:", { confined: true })).toThrow("Node.js 24.10");
    expect(closed).toBe(1);
    expect(() => new Driver(":memory:")).not.toThrow();
  });
});
