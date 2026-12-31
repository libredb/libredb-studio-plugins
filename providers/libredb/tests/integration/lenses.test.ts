/**
 * What the console and the panels say and do about the rows of a table and a collection: the columns, the indexes, and
 * the writes, which keep both. Every file is written by the library first and read by it again at the end, as the
 * application that owns it would.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { catalog, type Database, doc, kv, open, table } from "@libredb/libredb";
import type { ProviderImpl } from "@libredb/provider-sdk/calls";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import {
  AGENT_STATEMENTS,
  callContext,
  EDITOR,
  opened,
  query,
  readOnly,
  refusalOf,
  rejection,
} from "../helpers/served";

const EMPLOYEES = {
  primaryKey: "id",
  columns: { id: "string", name: "string", salary: "number?", meta: "object?" },
} as const;

let dir: string;
let file: string;
let provider: ProviderImpl<ServedHandle>;
let handle: ServedHandle;

/** What `body` answers on the file as the application opens it, with the editor's session closed. */
function application<T>(body: (db: Database) => T): T {
  const db = open({ path: file });
  try {
    return body(db);
  } finally {
    db.close();
  }
}

async function editor(policy = EDITOR): Promise<void> {
  ({ provider, handle } = await opened(file, { policy }));
}

const close = (): Promise<void> => provider.close(handle, callContext());
const run = (statement: string) => query(provider, handle, statement);
const refused = async (statement: string) => refusalOf(await rejection(run(statement)));

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(tmpdir(), "libredb-lenses-"));
  file = path.join(dir, "store.libredb");
  application((db) => {
    const people = doc(db, "people");
    people.put("1", { email: "ada@x.io", team: "core" });
    people.put("2", { email: "grace@x.io", team: "core" });
    people.createIndex("email", { unique: true });
    people.createIndex("team");
    const employees = table(db, "employees", EMPLOYEES);
    employees.insert({ id: "1", name: "Ada", salary: 5, meta: {} });
    employees.insert({ id: "2", name: "Grace" });
    employees.createIndex("name");
    doc(db, "notes").put("n1", { text: "a" });
    kv(db).set("config:theme", "dark");
  });
  await editor();
});

afterEach(async () => {
  await close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the columns and the indexes", () => {
  const describeOf = async (name: string, kind: string) => {
    const answer = await provider.objects?.tree?.(handle, { action: "describe", path: [name], kind }, callContext());
    if (answer === undefined || !("detail" in answer)) throw new Error("the tree described nothing");
    return answer.detail;
  };

  test("a nullable column has its plain type and the flag, and the object its indexes", async () => {
    expect(await describeOf("employees:*", "table")).toEqual({
      path: ["employees:*"],
      columns: [
        { name: "id", type: "string", nullable: false, isPrimary: true },
        { name: "name", type: "string", nullable: false, isPrimary: false },
        { name: "salary", type: "number", nullable: true, isPrimary: false },
        { name: "meta", type: "object", nullable: true, isPrimary: false },
      ],
      indexes: [{ name: "name", columns: ["name"], unique: false }],
      foreignKeys: [],
    });
    expect((await describeOf("people:*", "collection")).indexes).toEqual([
      { name: "email", columns: ["email"], unique: true },
      { name: "team", columns: ["team"], unique: false },
    ]);
    expect((await describeOf("notes:*", "collection")).indexes).toEqual([]);
  });

  test("the command Generate Command writes for a table runs, a nullable column among its columns", async () => {
    const { columns } = await describeOf("employees:*", "table");
    const { libredbSelectQuery } = await import("../../src/generators");
    const lines = (libredbSelectQuery(["employees:*"], columns, {} as never) ?? "").split("\n");
    const put = lines.find((line) => line.startsWith("put ")) ?? "";
    expect(put).toBe(`put employees:example '{"id":"example","name":"example","salary":1,"meta":{}}'`);
    expect((await run(put)).rows).toEqual([{ changed: 1 }]);
  });

  test("the indexes panel lists them, and the overview counts them", async () => {
    const panel = provider.monitoring?.panel;
    if (panel === undefined) throw new Error("the panels are not served");
    const index = (schemaName: string, tableName: string, name: string, isUnique: boolean) => ({
      schemaName,
      tableName,
      indexName: name,
      columns: [name],
      isUnique,
      isPrimary: false,
      indexSize: "N/A",
      scans: 0,
    });
    expect(await panel(handle, { panel: "indexes" }, callContext())).toEqual({
      indexes: [
        index("relational", "employees:*", "name", false),
        index("document", "people:*", "email", true),
        index("document", "people:*", "team", false),
      ],
    });
    expect(await panel(handle, { panel: "overview" }, callContext())).toMatchObject({
      overview: { tableCount: 4, indexCount: 3 },
    });
  });

  test("the empty key is a group of its own, and an index entry is none", async () => {
    await close();
    application((db) => kv(db).set("", "nothing"));
    await editor();
    const listed = await provider.objects?.tree?.(
      handle,
      { action: "list", container: [], kind: "keyspace" },
      callContext(),
    );
    expect(listed).toMatchObject({ objects: [{ name: "" }, { name: "config:*", rowCount: 1 }] });
  });

  test("a dropped index is gone from both", async () => {
    await close();
    application((db) => doc(db, "people").dropIndex("email"));
    await editor();
    expect((await describeOf("people:*", "collection")).indexes).toEqual([
      { name: "team", columns: ["team"], unique: false },
    ]);
  });
});

describe("a nullable column that a row does not have", () => {
  const shown = JSON.stringify({ id: "2", name: "Grace", salary: null, meta: null }, null, 2);

  test("is null in get, prefix and range, for the editor and the agent, and stays out of the file", async () => {
    expect((await run("get employees:2")).rows).toEqual([{ key: "employees:2", value: shown }]);
    expect((await run("prefix employees:2")).rows).toEqual([{ key: "employees:2", value: shown }]);
    expect((await run("range employees:2 employees:3")).rows).toEqual([{ key: "employees:2", value: shown }]);
    const agent = await opened(file, { policy: AGENT_STATEMENTS });
    try {
      expect((await readOnly(agent.provider, agent.handle, "get employees:2")).rows).toEqual([
        { key: "employees:2", value: shown },
      ]);
    } finally {
      await agent.provider.close(agent.handle, callContext());
    }
    await close();
    expect(application((db) => kv(db).get("employees:2"))).toBe('{"id":"2","name":"Grace"}');
    await editor();
  });

  test("is null beside a number that is shown as stored, and what is no row is shown as it is", async () => {
    await close();
    application((db) => {
      kv(db).set("employees:3", '{"id":"3","name":"L","salary":9007199254740993} ');
      kv(db).set("employees:4", "{}");
      kv(db).set("employees:5", "no JSON");
      kv(db).set("employees:6", "[1]");
    });
    await editor();
    expect((await run("range employees:3 employees:7")).rows.map(({ value }) => value)).toEqual([
      '{"id":"3","name":"L","salary":9007199254740993,"meta":null}',
      JSON.stringify({ salary: null, meta: null }, null, 2),
      "no JSON",
      "[\n  1\n]",
    ]);
  });
});

describe("a write", () => {
  test("to a collection keeps its indexes: the application finds the new document, and not the old one", async () => {
    expect((await run(`put people:1 '{"email":"lovelace@x.io","team":"math"}'`)).rows).toEqual([{ changed: 1 }]);
    expect((await run(`put people:3 '{"email":"edsger@x.io","team":"core"}'`)).rows).toEqual([{ changed: 1 }]);
    expect((await run("delete people:2")).rows).toEqual([{ changed: 1 }]);
    expect((await run("delete people:2")).rows).toEqual([{ changed: 0 }]);
    await close();
    const found = application((db) => {
      const people = doc(db, "people");
      const ids = (field: string, value: string) => [...people.find({ [field]: value })].map(({ id }) => id);
      return [ids("email", "ada@x.io"), ids("email", "lovelace@x.io"), ids("email", "grace@x.io"), ids("team", "core")];
    });
    expect(found).toEqual([[], ["1"], [], ["3"]]);
    await editor();
  });

  test("of a value a unique index has already is refused, and nothing is written", async () => {
    expect(await refused(`put people:3 '{"email":"ada@x.io"}'`)).toEqual({
      kind: "query",
      message: `libredb: "email" is unique in "people": "3" cannot have "ada@x.io", which "1" has`,
    });
    expect((await run("get people:3")).rows).toEqual([]);
  });

  test.each([
    ["put notes:n2 hello", "notes is a collection"],
    [`put notes:n2 {"text":"a"}`, "notes is a collection"],
    ["put notes:n2 [1]", "notes is a collection"],
    ["put notes:n2 null", "notes is a collection"],
    ["put employees:3 5", "employees is a table"],
  ])("%s is refused: a row is a JSON object", async (statement, what) => {
    const key = statement.split(" ")[1];
    expect(await refused(statement)).toEqual({
      kind: "query",
      message: `${what}, so the value of ${key} must be a JSON object. Write it in single quotes, which keep the double quotes in it: put ${key} '{"name":"value"}'`,
    });
  });

  test.each([
    [`{"id":"3","name":"L","age":1}`, 'libredb: unknown column "age" (not declared in the schema of this handle)'],
    [`{"id":"3"}`, 'libredb: missing required column "name"'],
    [`{"name":"L"}`, 'libredb: missing required column "id"'],
    [`{"id":"3","name":5}`, 'libredb: column "name" expected string, got number'],
    [`{"id":"3","name":"L","salary":"5"}`, 'libredb: column "salary" expected number?, got string'],
    [
      `{"id":"4","name":"L"}`,
      'The key employees:3 and the primary key of the row, "id": "4", name two rows. Write the same in both.',
    ],
  ])("of a row that breaks the schema is refused, and nothing is written: %s", async (row, message) => {
    expect(await refused(`put employees:3 '${row}'`)).toEqual({ kind: "query", message });
    expect((await run("prefix employees:")).rowCount).toBe(2);
  });

  test("of a row may leave a nullable column out, or say null", async () => {
    expect((await run(`put employees:3 '{"id":"3","name":"L"}'`)).rows).toEqual([{ changed: 1 }]);
    expect((await run(`put employees:4 '{"id":"4","name":"M","salary":null}'`)).rows).toEqual([{ changed: 1 }]);
    await close();
    expect(application((db) => table(db, "employees", EMPLOYEES).where({ name: "L" }).toArray())).toEqual([
      { id: "3", name: "L", salary: null, meta: null },
    ]);
    await editor();
  });

  test("of a number JavaScript cannot hold is refused, and one that is only spelled another way is not", async () => {
    expect(await refused(`put notes:n2 '{"n":9007199254740993}'`)).toEqual({
      kind: "query",
      message:
        "The value of notes:n2 holds a number with more digits than a JavaScript number keeps, so LibreDB would store another number. Write it with fewer digits, or as a string where the schema allows one.",
    });
    expect((await run(`put notes:n2 '{"n":19.90}'`)).rows).toEqual([{ changed: 1 }]);
    expect((await run("get notes:n2")).rows).toEqual([{ key: "notes:n2", value: '{\n  "n": 19.9\n}' }]);
  });

  test("over a value that is no JSON, where there is an index, says to delete it, and the delete works", async () => {
    await close();
    application((db) => kv(db).set("people:9", "no JSON"));
    await editor();
    expect((await run("delete people:9")).rows).toEqual([{ changed: 1 }]);
    await close();
    application((db) => {
      doc(db, "people").dropIndex("email");
      kv(db).set("people:9", "no JSON");
    });
    await editor();
    expect(await refused(`put people:9 '{"team":"core"}'`)).toEqual({
      kind: "query",
      message:
        "What people:9 holds now is no JSON, so the index entries of it are not known, and nothing was written. Read it with get people:9, and delete it if it is not needed: delete people:9. If a put is refused after that as well, the application has to build the index again with createIndex.",
    });
    expect((await run("get people:9")).rows).toEqual([{ key: "people:9", value: "no JSON" }]);
    await run("delete people:9");
    expect((await run(`put people:9 '{"team":"core"}'`)).rows).toEqual([{ changed: 1 }]);
    await close();
    expect(application((db) => [...doc(db, "people").find({ team: "core" })].map(({ id }) => id))).toEqual([
      "1",
      "2",
      "9",
    ]);
    await editor();
  });

  test("over a key with a space or a quote in it names the command that deletes that key and no other", async () => {
    await close();
    application((db) => {
      doc(db, "people").dropIndex("email");
      for (const key of ["people:a b", `people:it's "x"`]) kv(db).set(key, "no JSON");
      kv(db).set("people:a", '{"team":"core"}');
    });
    await editor();
    for (const typed of ["'people:a b'", `'people:it'"'"'s "x"'`]) {
      const refusal = await refused(`put ${typed} '{"team":"core"}'`);
      expect(refusal.message).toContain(`: delete ${typed}. If a put`);
      expect(refusal.message).toContain(`Read it with get ${typed}, `);
      expect((await refused(`put ${typed} 5`)).message).toEndWith(`put ${typed} '{"name":"value"}'`);
      expect((await run(`delete ${typed}`)).rows).toEqual([{ changed: 1 }]);
      expect((await run(`get ${typed}`)).rows).toEqual([]);
      expect((await run("get people:a")).rowCount).toBe(1);
    }
  });

  test("beside another document that is no JSON, where an index is unique, names that one and not its own key", async () => {
    await close();
    application((db) => kv(db).set("people:9", "no JSON"));
    await editor();
    for (const key of ["people:1", "people:3"]) {
      expect(await refused(`put ${key} '{"email":"new@x.io"}'`)).toEqual({
        kind: "query",
        message:
          "What people:9 holds is no JSON, so the unique indexes of people cannot be checked, and nothing was written. Read it with get people:9, and delete it if it is not needed: delete people:9. If a put is refused after that as well, the application has to build the index again with createIndex.",
      });
    }
    expect((await run("get people:1")).rowCount).toBe(1);
    await run("delete people:9");
    expect((await run(`put people:3 '{"email":"new@x.io"}'`)).rows).toEqual([{ changed: 1 }]);
  });

  test.each([
    ["people:2", "What people:2 holds now is no JSON"],
    ["people:1", "What people:2 holds is no JSON"],
  ])(
    "where text was written over an indexed document, %s is refused again after the delete, until createIndex",
    async (key, words) => {
      await close();
      application((db) => kv(db).set("people:2", "no JSON"));
      await editor();
      const put = `put ${key} '{"email":"new@x.io","team":"core"}'`;
      const refusal = await refused(put);
      expect(refusal.message).toStartWith(words);
      expect(refusal.message).toEndWith(
        "Read it with get people:2, and delete it if it is not needed: delete people:2. If a put is refused after that as well, the application has to build the index again with createIndex.",
      );
      expect((await run("get people:2")).rows).toEqual([{ key: "people:2", value: "no JSON" }]);
      expect((await run("delete people:2")).rows).toEqual([{ changed: 1 }]);
      expect((await refused(put)).message).toContain('createIndex("email", { unique: true }) builds it again');
      await close();
      application((db) => doc(db, "people").createIndex("email", { unique: true }));
      await editor();
      expect((await run(put)).rows).toEqual([{ changed: 1 }]);
    },
  );

  test.each([["date"], [""], [{ type: "date" }], [["string"]], [null], [5]])(
    "to a table with a column of type %j, as 0.3.1 recorded it, says so, and the reads and the delete work",
    async (when) => {
      await close();
      application((db) => {
        const entry = { kind: "relational", schema: { primaryKey: "id", columns: { id: "string", when } } };
        kv(db).set("odd:1", '{"id":"1","when":"x"}');
        db.transact((tx) => tx.set(Buffer.from("\u0000libredb:catalog:odd"), Buffer.from(JSON.stringify(entry))));
      });
      await editor();
      expect(await refused(`put odd:1 '{"id":"1","when":"y"}'`)).toEqual({
        kind: "query",
        message: expect.stringContaining(`does not have, "when": ${JSON.stringify(when)}, and LibreDB`),
      });
      expect((await run("get odd:1")).rowCount).toBe(1);
      expect((await run("prefix employees:")).rowCount).toBeGreaterThan(0);
      const request = { action: "describe", path: ["odd:*"], kind: "table" } as const;
      expect(await provider.objects?.tree?.(handle, request, callContext())).toMatchObject({
        detail: { columns: [{ name: "id" }, { name: "when", nullable: false }] },
      });
      expect((await run("delete odd:1")).rows).toEqual([{ changed: 1 }]);
      expect((await run("get odd:1")).rowCount).toBe(0);
    },
  );

  test.each(["employees:3", "people:3"])(
    "of %s that the disk refuses is the store's failure, not the command's",
    async (key) => {
      const disk = spyOn(fs, "fsyncSync").mockImplementation(() => {
        throw new Error("no space left");
      });
      try {
        const refusal = await refused(`put ${key} '{"id":"3","name":"L"}'`);
        expect(refusal.kind).toBe("database");
        expect(refusal.message).toContain("commit failed to reach the disk (no space left)");
      } finally {
        disk.mockRestore();
      }
    },
  );

  test("names no document that the library reads, though a byte order mark stands in front of it", async () => {
    await close();
    application((db) => {
      kv(db).set("people:1", '\uFEFF{"email":"ada@x.io","team":"core"}');
      kv(db).set("people9:1", "no JSON"); // lies in front of "people:", and is none of its rows
      kv(db).set("people:\u00e9", "no JSON");
    });
    await editor();
    for (const key of ["people:1", "people:3"]) {
      expect((await refused(`put ${key} '{"email":"new@x.io"}'`)).message).toStartWith(
        "What people:\u00e9 holds is no JSON",
      );
    }
  });

  test("names the key it was asked to write before any other that holds no JSON", async () => {
    await close();
    application((db) => {
      kv(db).set("people:1", "no JSON");
      kv(db).set("people:9", "no JSON");
    });
    await editor();
    expect((await refused(`put people:9 '{"email":"new@x.io"}'`)).message).toStartWith("What people:9 holds now is no");
  });

  test("to a collection whose unique index is wrong already is refused with the library's way out", async () => {
    await close();
    application((db) => kv(db).set("people:9", '{"email":"new@x.io"}'));
    await editor();
    const refusal = await refused(`put people:3 '{"email":"other@x.io"}'`);
    expect(refusal.kind).toBe("query");
    expect(refusal.message).toContain('createIndex("email", { unique: true }) builds it again');
  });

  test("to LibreDB's own keys is refused, and the file's catalog stays", async () => {
    for (const statement of ["put \u0000libredb:catalog:people {}", "delete \u0000libredb:catalog:people"]) {
      expect(await refused(statement)).toEqual({
        kind: "query",
        message:
          "This key is LibreDB's own: its catalog and its indexes are written by the library alone, together with the rows they describe.",
      });
    }
    await close();
    expect(application((db) => catalog(db).get("people")?.indexes?.length)).toBe(2);
    await editor();
  });

  test("to any other key stores the text as it is, and catalogs nothing", async () => {
    // A key without a colon is no row, whatever its name: "people", and "peoples", which is it and one letter.
    const RAW = ["config:theme", "people", "peoples", ":x", "free:1"];
    for (const key of RAW) {
      expect((await run(`put ${key} '{"n":9007199254740993}'`)).rows).toEqual([{ changed: 1 }]);
    }
    await close();
    const stored = application((db) => [[...catalog(db).keys()].sort(), RAW.map((key) => kv(db).get(key))]);
    expect(stored).toEqual([["employees", "notes", "people"], Array(RAW.length).fill('{"n":9007199254740993}')]);
    await editor();
    expect((await run("delete people")).rows).toEqual([{ changed: 1 }]);
  });
});
