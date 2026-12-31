/** An object's source: a view's statement put together, a body as a body, and a sentence where there is none. */
import { describe, expect, test } from "bun:test";
import type { Ask } from "../../src/ask";
import { asPath, nameOf } from "../../src/names";
import type { Kind } from "../../src/objects";
import { readSource, viewStatement } from "../../src/source";
import { catalogAnswer } from "../helpers/catalog";

const ask: Ask = async (sql, parameters) => catalogAnswer({ sql, parameters } as never)?.rows ?? [];
const partOf = async (path: readonly string[], kind: Kind, over: Ask = ask) => {
  const { parts } = await readSource(over, path, kind);
  expect(parts).toHaveLength(1);
  return parts[0];
};

describe("a view", () => {
  test("is its query behind CREATE VIEW, with its columns and without the server's comment", async () => {
    expect(await partOf(["Shop", "Open"], "view")).toMatchObject({
      form: "complete",
      language: "sql",
      text: `-- Put together from the query the server keeps, without the comment it adds of its own.
CREATE VIEW "Shop"."Open" ("a b",x) AS
SELECT id, n FROM Shop.Line`,
    });
  });

  test.each([
    ["SELECT 1 AS a", 'CREATE VIEW "s"."v" AS\nSELECT 1 AS a'],
    ["AS SELECT 1 AS a", 'CREATE VIEW "s"."v" AS\nSELECT 1 AS a'],
    ['("a)""b") SELECT 1', 'CREATE VIEW "s"."v" ("a)""b") AS\nSELECT 1'],
    [
      '("a""""b", "c(d", "e)f", x) SELECT 1 /*#OPTIONS {"a":1} */ ',
      'CREATE VIEW "s"."v" ("a""""b", "c(d", "e)f", x) AS\nSELECT 1',
    ],
    ["SELECT 1 /*#OPTIONS {} */ AS a", 'CREATE VIEW "s"."v" AS\nSELECT 1 /*#OPTIONS {} */ AS a'],
    ["SELECT '/*#OPTIONS {} */' AS a", 'CREATE VIEW "s"."v" AS\nSELECT \'/*#OPTIONS {} */\' AS a'],
  ])("%s", (definition, statement) => {
    expect(viewStatement(["s", "v"], definition).split("\n").slice(1).join("\n")).toBe(statement);
  });

  test("whose text the server does not state, and one that is not there", async () => {
    expect(await partOf(["Shop", "Closed"], "view")).toMatchObject({
      unavailable: expect.stringContaining("may not read"),
    });
    await expect(partOf(["Shop", "None"], "view")).rejects.toMatchObject({ kind: "query" });
  });

  test("a query as long as the catalog keeps is a part of one", async () => {
    const long: Ask = async () => [[`\u0002SELECT '${"x".repeat(1_048_600)}'`]];
    expect(await partOf(["s", "v"], "view", long)).toMatchObject({
      form: "partial",
      truncated: { limit: expect.any(Number) },
    });
  });
});

describe("a routine and a trigger", () => {
  test("are their body alone", async () => {
    const body = await partOf(["Shop", "Total"], "function");
    expect(body).toMatchObject({ form: "partial", label: "Body" });
    expect(body).toHaveProperty(
      "text",
      expect.stringMatching(/ObjectScript the server made of it\.\n\tquit \{"a":1\.50\}\.a $/),
    );
    expect(await partOf(["Shop", "Item", "Log"], "trigger")).toMatchObject({
      text: expect.stringContaining("\tNew x\r\n\tQuit"),
    });
  });

  test("cut by the catalog say so, and an empty one is told", async () => {
    expect(await partOf(["Tools", "Clean"], "function")).toMatchObject({
      truncated: { limit: 8_192, reason: "The server's catalog holds no more than 8,192 characters of it." },
    });
    expect(await partOf(["Shop", "Line", "Log"], "trigger")).toHaveProperty("unavailable");
    expect(await partOf(["Shop", "Old_Extent"], "procedure")).toHaveProperty("unavailable");
  });
});

test("a table has none, and nothing is asked for it", async () => {
  const none: Ask = () => Promise.reject(new Error("asked"));
  expect(await partOf(["Shop", "Item"], "table", none)).toMatchObject({
    unavailable: expect.stringContaining("no statement"),
  });
});

test("a name is held to what one can be, and each part is quoted by itself", () => {
  expect(asPath(["a.b", 'c"d'])).toBe('"a.b"."c""d"');
  for (const name of ["", "a\nb", "a\0", "x".repeat(256), "\ud800"]) {
    expect(() => nameOf(name)).toThrow("is not a name InterSystems IRIS can have. Nothing was sent.");
  }
});
