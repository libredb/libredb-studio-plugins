/** The tree: how names go into its queries, what its rows become, and what is told of a list that is too long. */
import { afterEach, describe, expect, test } from "bun:test";
import { MAX_DESCRIBED, MAX_LISTED, MAX_SCHEMAS } from "../../src/objects";
import { MAX_CATALOG_BYTES } from "../../src/result";
import { fetchSizeOf, type HanaServer, type Reply, startHanaServer } from "../helpers/hana-server";
import { type Opened, opened, refusalOf } from "../helpers/served";
import { table, type WirePart } from "../helpers/wire";

const FETCH = 71;
let server: HanaServer;
let on: Opened;
afterEach(async () => {
  await on.close();
  await server.stop();
});

type Rows = readonly (readonly (string | number | null)[])[];

/** A server that answers the queries by a part of their text, the first that fits. */
async function serving(answers: Readonly<Record<string, Rows | Exclude<Reply, readonly unknown[]>>>): Promise<void> {
  // What a cursor still has, which the package reads to its end before it asks anything else.
  let rest: Rows = [];
  server = await startHanaServer({
    answer(request) {
      if (request.type === FETCH) {
        const rows = rest.slice(0, fetchSizeOf(request));
        rest = rest.slice(rows.length);
        return [{ ...(table(rows)[2] as WirePart), attributes: rest.length === 0 ? 17 : 0 }];
      }
      const found = Object.entries(answers).find(([part]) => request.text.includes(part))?.[1] ?? [];
      if (!Array.isArray(found)) return found as Reply;
      const rows = found as Rows;
      rest = rows.slice(32);
      return resultSetOf(rows.slice(0, 32), rest.length === 0);
    },
  });
  on = await opened(server.port);
}

function resultSetOf(rows: Rows, last: boolean): readonly WirePart[] {
  const [columns, cursor, first] = table(rows) as [WirePart, WirePart, WirePart];
  return [columns, cursor, { ...first, attributes: last ? 17 : 0 }];
}

const SCHEMA = `O'Brien "x"`;

test("the schemas are listed, and the connection's own is marked", async () => {
  await serving({ "SYS.SCHEMAS": [["ALICE"], ["/BIC/x"]] });
  expect(await on.tree({ action: "containers" })).toEqual({
    containers: [
      { path: ["ALICE"], name: "ALICE", level: 0, isSessionDefault: true },
      { path: ["/BIC/x"], name: "/BIC/x", level: 0 },
    ],
  });
});

test("a name goes into a query as a string alone, its quotes doubled", async () => {
  await serving({ "COUNT(*) N": [["table", 3]], "SYS.TABLES": [["T"]] });
  expect(await on.tree({ action: "count", container: [SCHEMA] })).toEqual({ counts: { table: { count: 3 } } });
  await on.tree({ action: "list", container: [SCHEMA], kind: "table" });
  for (const statement of server.statements()) expect(statement).toContain(`SCHEMA_NAME = 'O''Brien "x"'`);
  const { message } = await refusalOf(on.tree({ action: "count", container: ["a\0' OR 1 = 1"] }));
  expect(message).toContain("NUL");
});

test("an invalid object is marked, and a trigger stands under its table where they share the schema", async () => {
  await serving({
    "SYS.VIEWS": [
      ["GOOD", "TRUE"],
      ["BAD", "FALSE"],
    ],
    "SYS.TRIGGERS": [
      ["OWN", "TRUE", "S", "T"],
      ["FAR", "TRUE", "OTHER", "T"],
    ],
  });
  expect((await on.tree({ action: "list", container: ["S"], kind: "view" })).objects).toEqual([
    { path: ["S", "GOOD"], name: "GOOD", kind: "view" },
    { path: ["S", "BAD"], name: "BAD", kind: "view", status: "invalid" },
  ]);
  const { objects } = await on.tree({ action: "list", container: ["S"], kind: "trigger" });
  expect(objects.map(({ path }) => path)).toEqual([
    ["S", "T", "OWN"],
    ["S", "FAR"],
  ]);
});

const COLUMNS = [
  ["T", "ID", "INTEGER", 10, 0, "FALSE", null],
  ["T", "NAME", "NVARCHAR", 20, null, "TRUE", "x"],
  ["T", "AMOUNT", "DECIMAL", 10, 2, "TRUE", null],
  ["T", "RATE", "DECIMAL", 34, null, "TRUE", null],
];
const DETAILS = {
  "SYS.TABLE_COLUMNS": COLUMNS,
  "SYS.INDEXES": [
    ["T", "P", "PRIMARY KEY", "ID"],
    ["T", "U", "UNIQUE", "NAME"],
    ["T", "U", "UNIQUE", "AMOUNT"],
    ["T", "I", null, "RATE"],
    ["MADE_SINCE", "I", null, "A"],
  ],
  "SYS.REFERENTIAL_CONSTRAINTS": [
    ["T", "ID", "S", "PARENT", "ID"],
    ["T", "NAME", "OTHER", "PARENT", "NAME"],
  ],
  "COUNT(*)": [[3]],
};

describe("a table", () => {
  test("is described with its types, its keys and its indexes", async () => {
    await serving(DETAILS);
    const { detail } = await on.tree({ action: "describe", path: ["S", "T"], kind: "table" });
    expect(detail).toEqual({
      path: ["S", "T"],
      columns: [
        { name: "ID", type: "INTEGER", nullable: false, isPrimary: true },
        { name: "NAME", type: "NVARCHAR(20)", nullable: true, isPrimary: false, defaultValue: "x" },
        { name: "AMOUNT", type: "DECIMAL(10,2)", nullable: true, isPrimary: false },
        { name: "RATE", type: "DECIMAL", nullable: true, isPrimary: false },
      ],
      indexes: [
        { name: "P", columns: ["ID"], unique: true, constraint: "primary-key" },
        { name: "U", columns: ["NAME", "AMOUNT"], unique: true },
        { name: "I", columns: ["RATE"], unique: false },
      ],
      foreignKeys: [
        { columnName: "ID", referencedTable: "PARENT", referencedPath: ["S", "PARENT"], referencedColumn: "ID" },
        {
          columnName: "NAME",
          referencedTable: "OTHER.PARENT",
          referencedPath: ["OTHER", "PARENT"],
          referencedColumn: "NAME",
        },
      ],
    });
  });

  test("that is not there, or that the user may not see, is told", async () => {
    await serving({ "SYS.TABLE_COLUMNS": [["OTHER", "ID", "INTEGER", 10, 0, "FALSE", null]] });
    expect((await refusalOf(on.tree({ action: "describe", path: ["S", "T"], kind: "table" }))).message).toBe(
      "S.T does not exist, or this user may not see it.",
    );
  });

  test("is one of many read together, whose number the answer states where it is not all", async () => {
    await serving(DETAILS);
    const answer = await on.tree({ action: "describeMany", container: ["S"], kind: "table", limit: 5_000 });
    expect(answer.details).toHaveLength(1);
    expect(answer.truncated).toEqual({ limit: 1, reason: "Only the first 1 of 3 are described." });
    expect(server.statements().filter((each) => each.includes(`LIMIT ${MAX_DESCRIBED})`))).toHaveLength(3);
  });
});

test("a list past its bound is refused whole", async () => {
  await serving({
    "SYS.SCHEMAS": Array.from({ length: MAX_SCHEMAS + 1 }, (_, index) => [`S${index}`]),
  });
  expect((await refusalOf(on.tree({ action: "containers" }))).message).toBe(
    `This list holds more than ${MAX_SCHEMAS} names, which is more than Studio reads.`,
  );
  await on.tree({ action: "list", container: ["S"], kind: "sequence" }).catch(() => {});
  expect(server.statements().at(-1)).toEndWith(`LIMIT ${MAX_LISTED + 1}`);
});

test("one read of the tree takes 64 MiB of answers together at the most, and the next one is read again", async () => {
  await serving({
    "SYS.SCHEMAS": Array.from({ length: 2_200 }, () => ["x".repeat(32_000)]),
    "SYS.TABLES": [["T", "TRUE"]],
  });
  expect(2_200 * 32_000).toBeGreaterThan(MAX_CATALOG_BYTES);
  expect((await refusalOf(on.tree({ action: "containers" }))).message).toContain("larger than 64 MiB together");
  expect((await on.tree({ action: "list", container: ["S"], kind: "table" })).objects).toHaveLength(1);
});

describe("a definition", () => {
  test("is asked by a name in two quotes, and is the server's text", async () => {
    await serving({ GET_OBJECT_DEFINITION: [["S", "T", 1, "TABLE", 'CREATE COLUMN TABLE "S"."T"']] });
    expect(await on.source([SCHEMA, "T"], "table")).toBe('CREATE COLUMN TABLE "S"."T"');
    expect(server.statements().at(-1)).toBe(`CALL SYS.GET_OBJECT_DEFINITION('"O''Brien "x""', '"T"')`);
  });

  test("that the user may not read, or that is empty, is no failure", async () => {
    for (const answer of [{ error: { code: 258, message: "insufficient privilege" } }, [["S", "T", 1, "TABLE", ""]]]) {
      // oxlint-disable-next-line no-await-in-loop -- each answer is its own server.
      await on?.close().catch(() => {});
      // oxlint-disable-next-line no-await-in-loop -- each answer is its own server.
      await server?.stop();
      // oxlint-disable-next-line no-await-in-loop -- each answer is its own server.
      await serving({ GET_OBJECT_DEFINITION: answer });
      // oxlint-disable-next-line no-await-in-loop -- each answer is its own server.
      expect(await on.source(["S", "T"], "table")).toBe("");
    }
  });
});
