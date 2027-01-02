/** What an answer that is an error becomes: its kind, its words without the class in front, and no secret. */
import { describe, expect, test } from "bun:test";
import { jsonOf } from "../../src/answer";
import { quotedText, refusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import { captured, VERSIONS } from "../helpers/captures";
import { PASSWORD } from "../helpers/credentials";

const FORMS = secretForms([PASSWORD]);
const UNSEEN = "A name this user has no right to is answered in the same way.";
const told = (status: number, message: string, code = 4000) =>
  refusalOf({ status, text: "", body: { error: { message, code } } }, FORMS);
const plain = (status: number, text = "") => refusalOf({ status, text, body: undefined }, FORMS);

describe.each(VERSIONS)("CrateDB %s", (version) => {
  const refusal = (sql: string, as?: string) => {
    const { status, text } = captured(version, sql, as);
    return refusalOf({ status, text, body: jsonOf(text) }, FORMS);
  };

  test.each([
    ["select nope from edits", "query", "Column nope unknown."],
    ["select * from nothere", "query", `Relation 'nothere' unknown. ${UNSEEN}`],
    ["select * from nowhere.nothere", "query", `Schema 'nowhere' unknown. ${UNSEEN}`],
    ["select nofunc(1)", "query", "Unknown function: nofunc(1)."],
    ["select 1 / 0", "query", "/ by zero."],
    [
      "select * from shut",
      "query",
      `The relation "doc.shut" doesn't support or allow READ operations, as it is currently closed.`,
    ],
    ["insert into edits (id, v) values (1, 'again')", "query", "A document with the same primary key exists already."],
    ["selec 1", "query", "mismatched input 'selec'."],
    ["select *\nfrom edits\nwhre id = 1", "query", "mismatched input 'id' expecting {<EOF>, ';'}."],
    ["select 1; select 2", "query", "mismatched input 'select' expecting <EOF>."],
  ] as const)("%s", (sql, kind, message) => {
    expect(refusal(sql)).toMatchObject({ kind, message });
  });

  test("the place of a fault is the server's, in what was sent", () => {
    expect(refusal("selec 1").facts.place).toEqual([1, 32]);
    expect(refusal("select *\nfrom edits\nwhre id = 1").facts.place).toEqual([3, 6]);
    expect(refusal("select 1 / 0").facts.place).toBeUndefined();
  });

  test("a missing right, and a sign-in that is refused", () => {
    expect(refusal("insert into edits (id) values (3)", "reader")).toMatchObject({
      kind: "permission",
      message:
        "The server does not allow this for the user of the connection: Missing 'DML' privilege for user 'reader'.",
    });
    const sql = "SELECT version() AS version, current_user AS name, current_schema AS schema";
    expect(refusal(sql, "wrong")).toMatchObject({
      kind: "authentication",
      message: "The server refused the user name or the password.",
    });
  });
});

describe("an error", () => {
  test.each([
    // Its code is another one in each major version.
    [
      500,
      "JobKilledException[Job killed. KILL invoked by user: a]",
      5005,
      "database",
      "The statement was ended on the server.",
    ],
    [
      500,
      "JobKilledException[Job killed. KILL invoked by user: a]",
      5030,
      "database",
      "The statement was ended on the server.",
    ],
    [
      500,
      "JobKilledException[Job killed. statement_timeout (1s)]",
      5030,
      "timeout",
      "The server ended the statement at its own time limit.",
    ],
    [
      503,
      "UnavailableShardsException[the shard 0 of table [a/b] is not available]",
      5002,
      "database",
      "A part of this table is not available now: the shard 0 of table [a/b] is not available.",
    ],
    [
      500,
      "UnavailableShardsException[the shard 0 is not available]",
      5000,
      "database",
      "A part of this table is not available now: the shard 0 is not available.",
    ],
    [
      503,
      "ClusterBlockException[blocked]",
      5001,
      "database",
      "The server is not ready yet, or a part of it is away: blocked.",
    ],
    [
      403,
      "ReadOnlyException[Only read operations allowed on this node. Statement: `drop table t` is a write-operation]",
      4031,
      "permission",
      "This node takes reads alone (node.sql.read_only).",
    ],
    [500, "NullPointerException[null]", 5000, "database", "NullPointerException."],
    [500, "", 5000, "database", "The server failed without a word."],
    [400, "no class at all", 4000, "query", "no class at all."],
    [400, "SQLParseException[a [list] of\n two\tlines]", 4000, "query", "a [list] of two lines."],
  ] as const)("%i %j with %i", (status, message, code, kind, sentence) => {
    expect(told(status, message, code)).toMatchObject({ kind, message: sentence, facts: { status, code } });
  });

  test("says whether the statement may have been carried out", () => {
    expect(told(500, "a", 5000).facts.unsettled).toBe(true);
    expect(told(400, "a").facts.unsettled).toBe(false);
    expect(told(500, "JobKilledException[Job killed.]", 5005).facts).toMatchObject({
      unsettled: false,
      isKilled: true,
    });
  });

  test("a text with the password is withheld whole, and a long one is cut", () => {
    expect(told(400, `SQLParseException[near ${PASSWORD}]`).message).toBe(
      "(the server's text was withheld because it contained the configured credential).",
    );
    expect(told(400, `X[${"y".repeat(5_000)}]`).message).toBe(`${"y".repeat(1_000)}...`);
    expect(quotedText("a\u202eb", FORMS)).toBe("a\\u202eb");
  });
});

describe("an answer without an error of CrateDB", () => {
  test.each([
    [
      401,
      'No valid auth.host_based.config entry found for host "10.0.0.1", user "a", protocol "http"',
      "authentication",
      "The server has no rule that lets this user in from here with what was sent. Check the password, and whether it asks for TLS or a client certificate.",
    ],
    [401, "<html>nginx</html>", "authentication", "The server refused the user name or the password."],
    [403, "", "connection", "The answer is not one of CrateDB. Check Host and Port."],
    [404, "<html>nginx</html>", "connection", "The answer is not one of CrateDB. Check Host and Port."],
    [405, "", "connection", "The server answered HTTP 405. Check Host and Port."],
    [413, "", "query", "The server takes no request of this size."],
    [502, "<html>nginx</html>", "connection", "The server answered HTTP 502. Check Host and Port."],
  ] as const)("%i %j", (status, text, kind, message) => {
    expect(plain(status, text)).toMatchObject({ kind, message });
  });
});
