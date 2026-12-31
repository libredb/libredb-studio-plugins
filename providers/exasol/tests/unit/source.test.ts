/** The text of a view, a function and a script as the server keeps it, without the passwords a view may hold. */
import { describe, expect, test } from "bun:test";
import { readSource, withoutPasswords } from "../../src/source";
import { scripted } from "../helpers/read";

const textOf = async (kind: string, stored: unknown, schema = "S", name = "it's") => {
  const { read, asked } = scripted({ _TEXT: [[stored]] });
  const { parts } = await readSource(read, [schema, name], kind);
  return { part: parts[0], asked };
};

test.each([
  ["view", 'CREATE VIEW S."it\'s" AS SELECT 1', "it's", "EXA_ALL_VIEWS"],
  ["function", "FUNCTION S.F() RETURN DOUBLE IS BEGIN RETURN 1; END F;", "F", "EXA_ALL_FUNCTIONS"],
  ["script", "CREATE LUA SCRIPT S.\"L\" () AS\nquery([[IDENTIFIED BY 'x']])", "L", "EXA_ALL_SCRIPTS"],
])("a %s is shown as a statement that makes it again", async (kind, stored, name, view) => {
  const { part, asked } = await textOf(kind, stored, "S", name);
  expect(part).toEqual({
    id: "definition",
    label: "Definition",
    text: kind === "function" ? `CREATE ${stored}` : stored,
    language: "sql",
    form: "complete",
    // The server builds the head of a script anew, and keeps the other texts as they were written.
    origin: kind === "script" ? "regenerated" : "stored",
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(`FROM SYS.${view} WHERE`);
  expect(asked[0]).toEndWith(`_NAME = '${name.replaceAll("'", "''")}'`);
});

test.each([
  ["script", 'CREATE LUA SCRIPT "it\'s" () AS\nx', 'CREATE LUA SCRIPT "S"."it\'s" () AS\nx', "it's"],
  ["view", "CREATE OR REPLACE VIEW v AS SELECT 1", 'CREATE OR REPLACE VIEW "S".v AS SELECT 1', "V"],
  ["function", "FUNCTION [F] () RETURN INT IS BEGIN RETURN 1; END;", undefined, "F"],
  ["view", "CREATE VIEW s . v AS SELECT 1", "CREATE VIEW s . v AS SELECT 1", "V"],
  ["view", "CREATE VIEW \uFB02oo AS SELECT 1", 'CREATE VIEW "S".\uFB02oo AS SELECT 1', "\uFB02OO"],
  ["view", "CREATE VIEW", "CREATE VIEW", "V"],
])("a %s that was made without its schema is shown with it: %j", async (kind, stored, shown, name) => {
  const { part } = await textOf(kind, stored, "S", name);
  expect(part).toMatchObject({ text: shown ?? 'CREATE FUNCTION "S".[F] () RETURN INT IS BEGIN RETURN 1; END;' });
});

test.each([
  ["view", "CREATE OR REPLACE VIEW S.OLD AS SELECT 1", 'CREATE OR REPLACE VIEW "S"."NEW" AS SELECT 1'],
  ["view", "CREATE VIEW old AS SELECT 1", 'CREATE VIEW "S"."NEW" AS SELECT 1'],
  ["view", "CREATE VIEW BEFORE . /* a */ NEW (A) AS SELECT 1", 'CREATE VIEW "S"."NEW" (A) AS SELECT 1'],
  ["view", 'CREATE VIEW S."new" AS SELECT 1', 'CREATE VIEW "S"."NEW" AS SELECT 1'],
  ["function", "FUNCTION [S].[OLD]() RETURN INT IS BEGIN RETURN 1; END;", undefined],
])("a %s names itself after a rename, never the object that has its old name: %j", async (kind, stored, shown) => {
  const { part } = await textOf(kind, stored, "S", "NEW");
  expect(part).toMatchObject({ text: shown ?? 'CREATE FUNCTION "S"."NEW"() RETURN INT IS BEGIN RETURN 1; END;' });
});

test.each([
  ["OLD() RETURN INT IS BEGIN IF 1 THEN RETURN 1; END IF; END old;\n/", 'IF 1 THEN RETURN 1; END IF; END "NEW";\n/'],
  ["OLD() RETURN INT IS BEGIN IF 1 THEN RETURN 1; END IF; END;", "IF 1 THEN RETURN 1; END IF; END;"],
  ["OTHER.NEW() RETURN INT IS BEGIN IF 1 THEN RETURN 1; END IF; END NEW;", 'IF 1 THEN RETURN 1; END IF; END "NEW";'],
  ["OLD() RETURN INT IS BEGIN RETURN 1; END\u00a0OLD;", 'RETURN 1; END\u00a0"NEW";'],
])("a renamed function has its name behind its last END too: %j", async (stored, body) => {
  const { part } = await textOf("function", `FUNCTION ${stored}`, "S", "NEW");
  expect(part).toMatchObject({ text: `CREATE FUNCTION "S"."NEW"() RETURN INT IS BEGIN ${body}` });
});

test("a function whose name is a word of its text keeps that text", async () => {
  const body = "() RETURN INT IS BEGIN IF 1 THEN RETURN 1; END IF; END";
  const { part } = await textOf("function", `FUNCTION "IF"${body}`, "S", "NEW");
  expect(part).toMatchObject({ text: `CREATE FUNCTION "S"."NEW"${body}` });
  const named = await textOf("function", 'FUNCTION "END"() RETURN INT IS BEGIN RETURN 1; END "END";', "S", "NEW");
  expect(named.part).toMatchObject({ text: 'CREATE FUNCTION "S"."NEW"() RETURN INT IS BEGIN RETURN 1; END "NEW";' });
});

test("a view that is named by a word of its head is renamed as any other", async () => {
  for (const name of ['"VIEW"', "[END]"]) {
    const { part } = await textOf("view", `CREATE FORCE VIEW ${name} ("A", b) AS SELECT 1, 2`, "S", "NEW");
    expect(part).toMatchObject({ text: 'CREATE FORCE VIEW "S"."NEW" ("A", b) AS SELECT 1, 2' });
  }
});

test("a view keeps a name behind an END", async () => {
  const { part } = await textOf("view", "CREATE VIEW OLD AS SELECT CASE WHEN TRUE THEN 1 END OLD", "S", "NEW");
  expect(part).toMatchObject({ text: 'CREATE VIEW "S"."NEW" AS SELECT CASE WHEN TRUE THEN 1 END OLD' });
});

test("a schema with a quote in its name stands in quotes in front of the name", async () => {
  const { part } = await textOf("view", "CREATE VIEW V AS SELECT 1", 'a"b', "V");
  expect(part).toMatchObject({ text: 'CREATE VIEW "a""b".V AS SELECT 1' });
});

test("one that is gone, a table, and a path that is none are told as such", async () => {
  await expect(textOf("view", null)).rejects.toThrow("refresh the tree");
  await expect(readSource(scripted({}).read, ["S", "V"], "view")).rejects.toThrow("refresh the tree");
  const { read, asked } = scripted({});
  await expect(readSource(read, ["S", "T"], "table")).rejects.toThrow("Nothing was sent.");
  await expect(readSource(read, ["S"], "view")).rejects.toThrow("Nothing was sent.");
  expect(asked).toEqual([]);
});

test("a long text says that it was cut", async () => {
  const { part } = await textOf("view", `CREATE VIEW V AS SELECT '${"x".repeat(1_500_000)}'`);
  expect(part).toMatchObject({ truncated: { limit: 1_000_000 } });
});

describe("a password in a view", () => {
  const HIDDEN = "-- A password in this text is not shown.\n";

  test.each([
    ["IDENTIFIED BY 'secret' x", "IDENTIFIED BY '***' x"],
    ["identified  by\n'secret'", "identified  by\n'***'"],
    ["IDENTIFIED /* a */ BY -- b\n 'sec''ret'", "IDENTIFIED /* a */ BY -- b\n '***'"],
    ['IDENTIFIED BY "secret"', "IDENTIFIED BY '***'"],
    ["IDENTIFIED BY 'one' IDENTIFIED BY 'two'", "IDENTIFIED BY '***' IDENTIFIED BY '***'"],
    ["IDENTIFIED BY 'cut", "IDENTIFIED BY '***'"],
  ])("%j", (text, shown) => {
    expect(withoutPasswords(text)).toBe(`${HIDDEN}${shown}`);
  });

  test("is hidden behind every space the server takes", () => {
    for (const space of "\u000B\u000C\u0085\u00A0\u1680\u180E\u2003\u2028\u2029\u202F\u205F\u3000") {
      const text = `IDENTIFIED${space}BY${space}'secret'`;
      expect(withoutPasswords(text)).toBe(`${HIDDEN}IDENTIFIED${space}BY${space}'***'`);
    }
  });

  test.each(["SELECT 'IDENTIFIED BY' || 'a'", "SELECT 1 -- IDENTIFIED BY 'a'", "ORDER BY 'a'", "IDENTIFIED BY x"])(
    "is not in %j",
    (text) => {
      expect(withoutPasswords(text)).toBe(text);
    },
  );
});
