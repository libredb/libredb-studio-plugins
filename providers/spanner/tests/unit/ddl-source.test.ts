/** What the DDL says of one object, read by its tokens: a name in a comment, a default or another object is none. */
import { describe, expect, test } from "bun:test";
import { foreignKeysIn, statementsOf } from "../../src/ddl-source";

const g = (name: string, schema = "") => ({ schema, name });

const DDL = [
  "CREATE TABLE Other (a STRING(MAX) DEFAULT ('CREATE TABLE T (x)')) PRIMARY KEY (a)",
  "/* CREATE TABLE T */ CREATE TABLE TT (a INT64) PRIMARY KEY (a)",
  "CREATE TABLE IF NOT EXISTS `T` (a INT64) PRIMARY KEY (a)",
  "CREATE TABLE s.T (a INT64) PRIMARY KEY (a)",
  "CREATE INDEX TByA ON T (a)",
  "CREATE UNIQUE NULL_FILTERED INDEX IF NOT EXISTS s.X ON s.T (a)",
  "CREATE VECTOR INDEX V ON T (a)",
  "CREATE INDEX T ON Other (a)",
  "CREATE OR REPLACE VIEW T2 SQL SECURITY INVOKER AS SELECT 1",
  "ALTER TABLE T ADD COLUMN b INT64",
];

describe("the statements of an object", () => {
  test("are the one that makes it and a table's indexes", () => {
    expect(statementsOf(DDL, "table", g("T"), "g")).toEqual([DDL[2], DDL[4], DDL[6]] as string[]);
    expect(statementsOf(DDL, "table", g("T", "s"), "g")).toEqual([DDL[3], DDL[5]] as string[]);
    expect(statementsOf(DDL, "view", g("T2"), "g")).toEqual([DDL[8]] as string[]);
  });

  test("are none of an object of another kind or none at all", () => {
    expect(statementsOf(DDL, "view", g("T"), "g")).toEqual([]);
    expect(statementsOf(DDL, "table", g("Nope"), "g")).toEqual([]);
  });

  test("take GoogleSQL's names in either case, and PostgreSQL's as they are", () => {
    expect(statementsOf(DDL, "table", g("tt"), "g")).toHaveLength(1);
    const pg = ['CREATE TABLE "Mixed" (a bigint)', "CREATE TABLE Plain (a bigint)", 'CREATE TABLE "s.t".x (a bigint)'];
    expect(statementsOf(pg, "table", { schema: "public", name: "Mixed" }, "p")).toEqual([pg[0]] as string[]);
    expect(statementsOf(pg, "table", { schema: "public", name: "mixed" }, "p")).toEqual([]);
    expect(statementsOf(pg, "table", { schema: "public", name: "plain" }, "p")).toEqual([pg[1]] as string[]);
    expect(statementsOf(pg, "table", { schema: "s.t", name: "x" }, "p")).toEqual([pg[2]] as string[]);
  });
});

describe("the foreign keys of a table", () => {
  test("have their columns in the order of the key, with a name and without", () => {
    const ddl = [
      "CREATE TABLE R (x INT64, y INT64, CONSTRAINT k FOREIGN KEY (x, `y`) REFERENCES s.P (b, a), FOREIGN KEY (y) REFERENCES Q (c), CONSTRAINT ck CHECK (x > 0)) PRIMARY KEY (x)",
    ];
    expect(foreignKeysIn(ddl, "g")(g("R"))).toEqual([
      {
        name: "k",
        target: { schema: "s", name: "P" },
        pairs: [
          { column: "x", referenced: "b" },
          { column: "y", referenced: "a" },
        ],
      },
      { name: undefined, target: { schema: "", name: "Q" }, pairs: [{ column: "y", referenced: "c" }] },
    ]);
  });

  test("are none where a clause is not of the known form", () => {
    const ddl = ["CREATE TABLE R (x INT64, FOREIGN KEY (x + 1) REFERENCES P (a), FOREIGN KEY (x) REFERENCES P (a, b))"];
    expect(foreignKeysIn(ddl, "g")(g("R"))).toEqual([]);
    expect(foreignKeysIn(["CREATE TABLE R (FOREIGN KEY ("], "g")(g("R"))).toEqual([]);
  });
});
