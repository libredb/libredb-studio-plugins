/** What a refusal of the server becomes, over every one that was captured. */
import { describe, expect, test } from "bun:test";
import { AnswerError } from "../../src/errors";
import { refusalOf } from "../../src/refusals";
import { refusals, SERVERS } from "../helpers/captures";

const asked = { sql: "", schema: undefined, secretForms: [] as readonly string[] };
const said = (message: string, more: Partial<typeof asked> = {}, status = 1): string => {
  const error = refusalOf({ status, message }, { ...asked, ...more });
  return `${error.kind}: ${error.message}`;
};

describe.each(SERVERS)("every refusal of %s", (server) => {
  const all = refusals(server).map(({ sql, status, message }) => ({
    sql,
    raw: message,
    error: refusalOf({ status, message }, { ...asked, sql }),
  }));

  test("is a sentence with the server's code and without a value of the statement", () => {
    expect(all.length).toBeGreaterThan(35);
    for (const { sql, error } of all) {
      expect(error).toBeInstanceOf(AnswerError);
      expect([sql, error.message.toLowerCase().match(/secret|word'/)]).toEqual([sql, null]);
      expect(error.code).toMatch(/^[0-9A-Z]{5}$/);
      expect(error.message.length).toBeLessThan(400);
      expect(error.message).not.toMatch(/SQL statement[ :]*["\n]|\n/);
    }
  });

  test("shows the name of what is missing or there already", () => {
    const told = (sql: string): string => all.find((each) => each.sql === sql)!.error.message;
    const h2 = server.endsWith("h2");
    const place = (at: number): string => (h2 ? "" : ` (line 1, column ${at})`);
    const capitals = "A name without quotes is read in capitals.";
    expect(told("SELECT 'secret-word' FROM NOWHERE")).toBe(
      `The ${h2 ? "table" : "table or schema"} NOWHERE does not exist${place(27)}. ${capitals}`,
    );
    expect(told('SELECT * FROM "PUBLIC"."NOWHERE" WHERE 1 = 0')).toBe(
      `The table NOWHERE does not exist${place(15)}. ${capitals}`,
    );
    expect(told("SELECT NOWHERE, 'secret-word' FROM CITY")).toBe(`The column NOWHERE does not exist${place(8)}.`);
    expect(told("INSERT INTO CITY (ID, NOWHERE) VALUES (3, 'secret-word')")).toBe(
      `The column NOWHERE does not exist${place(23)}.`,
    );
    expect(told("SELECT NOFUNCTION('secret-word')")).toBe(
      `The server has no function NOFUNCTION for these arguments${place(8)}.`,
    );
    const [none, code] = [
      "INSERT INTO CITY (ID, CODE, NAME) VALUES (2, 'B', NULL)",
      "INSERT INTO CITY (ID, CODE, NAME) VALUES (3, 'secret-word', 'x')",
    ].map(told);
    expect(none).toBe(
      h2
        ? "The column NAME takes no NULL."
        : `The column ${server.startsWith("2.16") ? "AREA" : "NAME"} takes no NULL, and has no value of its own.`,
    );
    if (server !== "2.16.0-calcite") expect(code).toBe("A value is too long for the column CODE.");
    expect(told("DROP TABLE NOWHERE")).toBe(`The table NOWHERE does not exist. ${capitals}`);
    expect(told("DROP INDEX NOWHERE")).toBe("The index NOWHERE does not exist.");
    expect(told("CREATE TABLE CITY (ID INT PRIMARY KEY, V VARCHAR)")).toBe("The table CITY exists already.");
  });

  test("shows the place the server stopped at", () => {
    const told = (sql: string): string => all.find((each) => each.sql === sql)!.error.message;
    for (const sql of ["SELECT 'secret-word", "SELECT 'secret-word' # 1", "SELECT 'secret-word' FROM CITY GROUP BY"]) {
      expect(told(sql)).toMatch(/^The server cannot read this statement \(line 1, column \d+\)\.$/);
    }
  });
});

describe("a name", () => {
  test("is shown whole with a quote in it, cut at 200 characters, and never drawn as something else", () => {
    expect(said('42000: Failed to parse query. Table "odd ""t""" not found; SQL statement:\nx')).toContain(
      'table odd "t" does',
    );
    const long = said(`42000: Table doesn't exist: ${"n".repeat(5_000)}`);
    expect(long).toBe(`query: The table ${"n".repeat(200)} does not exist. A name without quotes is read in capitals.`);
    expect(said("42000: Table doesn't exist: a\u202eb\nc")).toContain("table a\\u202eb does");
  });

  test("of a missing object in the statement's own text is no name the server said", () => {
    const sql = `SELEC 'Table "secret" not found'`;
    const message = `42000: Failed to parse query. Syntax error in SQL statement "SELEC[*] 'Table ""secret"" not found'"; SQL statement:\n${sql} [42000-197]`;
    expect(said(message, { sql })).toBe("query: The server cannot read this statement (line 1, column 6).");
  });
});

describe("a column a value does not fit", () => {
  test("is named only where the server's words are the ones that hold its name in one place", () => {
    expect(said("23000: Value for a column 'D' is out of range. Maximum precision: 4, actual precision: 7")).toBe(
      "query: A value has more digits than the column D takes.",
    );
    for (const message of [
      "22004: Null value is not allowed for column 'A' in 'secret'",
      "23000: Value for a column 'secret' is too long. Maximum length: 3, actual length: 11, value 'x'",
      "23000: x Value for a column 'secret' is too long. Maximum length: 3, actual length: 11",
    ]) {
      expect(said(message)).toStartWith("query: The server refused it. ");
      expect(said(message)).not.toContain("secret");
    }
  });
});

describe("a place", () => {
  test("is counted in lines of the statement that was sent, and left out where the two do not agree", () => {
    const sql = "select 1\n , from t";
    const at = (copy: string): string =>
      said(
        `42000: Failed to parse query. Syntax error in SQL statement "${copy}"; SQL statement:\n${sql} [42000-197]`,
        { sql },
      );
    expect(at("SELECT 1\n , [*]FROM T")).toEndWith("statement (line 2, column 4).");
    expect(at("SOMETHING ELSE [*]")).toEndWith("cannot read this statement.");
    expect(at(`${"SELECT 1".padEnd(200)}[*]`)).toEndWith("cannot read this statement.");
  });
});

describe("what the server says besides", () => {
  test.each<readonly [string, string]>([
    ["50000: The query was cancelled while executing.", "cancelled: Somebody ended the statement on the server."],
    ["50000: Can not perform the operation because the cluster is inactive.", "connection: The cluster is not active"],
    [
      "50000: Failed to perform cache operation (cluster is in read-only mode)",
      "permission: The cluster is in read-only mode",
    ],
    ["42000: ALTER USER is not allowed for user: reader", "permission: This user may not manage users of the server."],
    ["42000: Query engine not found", "query: The hint in this statement names an SQL engine"],
    ["42000: Multiple statements queries are not supported.", "query: The server takes one statement at a time."],
    ["Query timed out", "query: The time the server allows the statement was over."],
    ["0A000: Unsupported query: SELECT 7777123 FROM T", "query: The server does not support this statement."],
  ])("%s", (message, sentence) => {
    expect(said(message)).toStartWith(sentence);
    expect(said(message)).not.toContain("7777123");
  });

  test("never repeats a word of the statement's own texts, in whatever case and wherever it stands", () => {
    const sql = "SELECT 'Secret-word, two', \"Name\" FROM T";
    expect(said("50000: Odd value secret here, WORD there; TWO of Name", { sql })).toBe(
      "query: The server refused it. The server said: Odd value ... here, ... there; ... of Name",
    );
  });

  test("is shown without what stands in quotes and brackets, and cut at 2,000 characters", () => {
    expect(said("50000: Odd [key=7777, val=8888] and 'x' there")).toBe(
      "query: The server refused it. The server said: Odd ... and ... there",
    );
    expect(said("50000: Odd [key=7777")).toBe("query: The server refused it. The server said: Odd ...");
    expect(said(`50000: ${"odd ".repeat(5_000)}`)).toHaveLength(
      "query: The server refused it. The server said: ".length + 2_000,
    );
  });

  test("is told by its own words, and not by what it repeats of the statement or of a value", () => {
    for (const message of [
      '50000: Odd "Division by zero" there',
      '50000: Odd "timed out" there; SQL statement: SELECT /* read-only mode */ 1',
      "50000: Odd; SQL statement:\nSELECT 'Division by zero' [50000-197]",
    ]) {
      expect(said(message)).toStartWith("query: The server refused it. The server said: Odd");
    }
  });

  test("a status decides where no words do", () => {
    expect(said("x", {}, 1_011)).toBe("query: The server closed this result. Run the statement again.");
    expect(said("Too many open cursors", {}, 1_010)).toStartWith("connection: ");
    expect(said("x", {}, 1_012)).toStartWith("permission: ");
    expect(said("Node is stopping", {}, 10)).toStartWith("connection: ");
    expect(said("Failed to set schema for DB connection for thread", { schema: "public" as never })).toBe(
      "query: The schema public does not exist. Names are compared with their letter case: PUBLIC, not public.",
    );
  });

  test("two texts side by side are told as that, and not by the server's own name for them", () => {
    expect(
      said(
        "42000: Failed to validate query. From line 1, column 8 to line 1, column 14: No match found for function signature $LiteralChain",
      ),
    ).toBe("query: Two texts stand side by side with nothing between them (line 1, column 8).");
  });

  test("the password and what is too long to be searched for it are not repeated", () => {
    expect(said("Refused hunter22 here", { secretForms: ["hunter22"] })).not.toContain("hunter22");
    expect(said("x".repeat(70_000)).length).toBeLessThan(200);
    for (const message of [
      '42000: Table "hunter22" not found',
      "42000: Table doesn't exist: hunter22",
      "42000: No match found for function signature hunter22(<INT>)",
      "22004: Null value is not allowed for column 'hunter22'",
      `42000: Table doesn't exist: ${"n".repeat(196)}hunter22`,
    ]) {
      expect(said(message, { secretForms: ["hunter22"] })).toContain("(the server's text was withheld");
    }
  });
});
