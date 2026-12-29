/** What a refusal of the server becomes: its kind, its words without the password and the statement, and its place. */
import { describe, expect, test } from "bun:test";
import { failureOf, quotedText, refusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import { captured, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";

const FORMS = secretForms([PASSWORD, BASIC]);
const plain = (status: number, text: string, forms: readonly string[] = FORMS) =>
  refusalOf({ status, text, body: undefined }, forms);

describe.each(VERSIONS)("the refusals of QuestDB %s", (version) => {
  test.each([
    ["select * from none", "table does not exist [table=none].", 14],
    ["select 'ü', nope from plain", "Invalid column: nope.", 12],
    ["selct 1", "table does not exist [table=selct].", 0],
    ["insert into plain values ('a', 1)", "inconvertible types: INT -> VARCHAR [from=1, to=name].", 31],
  ])("%s", (sql, message, at) => {
    const { status, text } = captured(version, sql);
    expect(refusalOf({ status, text, body: JSON.parse(text) }, FORMS)).toMatchObject({
      kind: "query",
      message,
      facts: { status: 400, at, unsettled: false },
    });
  });
});

test("a refused sign-in says which user is asked for, and that one is where there was none", () => {
  expect(plain(401, "Unauthorized\r\n")).toMatchObject({
    kind: "authentication",
    message:
      "The server refused the user name or the password. The user is http.user of server.conf, not the PostgreSQL user.",
  });
  expect(plain(401, "Unauthorized\r\n", []).message).toBe("The server asks for a user name and a password.");
});

test("a host name the server does not answer to is the connection's to change", () => {
  expect(plain(403, "host name rejected [host=quest]\r\n")).toMatchObject({ kind: "config" });
  expect(plain(403, "Forbidden\r\n")).toMatchObject({
    kind: "permission",
    message: "The server refuses this: Forbidden.",
  });
});

test.each([
  "<html><body>GET /exec?query=insert%20into%20people is blocked</body></html>",
  "Blocked: /exec?query=insert%20into%20people",
  "Blocked\nGET /exec",
  "",
])("a page or a text that repeats the address is not quoted: %j", (text) => {
  expect(plain(403, text)).toMatchObject({
    kind: "permission",
    message: "The server, or a proxy in front of it, refuses this with HTTP 403.",
  });
});

test.each([
  ["Write permission denied", "permission", "The server refuses to write: Write permission denied."],
  ["insert, Write permission denied", "permission", "The server refuses to write: insert, Write permission denied."],
  ["Query cancellation is disabled", "permission", "The server refuses to write: Query cancellation is disabled."],
  ["no such column: Write permission denied!", "query", "no such column: Write permission denied!"],
  ["cancelled by user [fd=3]", "cancelled", "Somebody cancelled the statement on the server."],
  ["timeout, query aborted [fd=1]", "timeout", "The statement took longer than its time, and the server ended it."],
] as const)("%s", (words, kind, message) => {
  expect(failureOf({ words, at: 3 }, FORMS, { status: 400 })).toMatchObject({ kind, message });
});

test("a failure of the server leaves open what became of the statement", () => {
  const body = { error: "It failed", position: 0 };
  expect(refusalOf({ status: 500, text: "", body }, [])).toMatchObject({
    kind: "database",
    message: "It failed.",
    facts: { unsettled: true },
  });
  expect(plain(502, "<html>")).toMatchObject({
    kind: "database",
    message: "The server failed without a word.",
    facts: { unsettled: true },
  });
  expect(plain(404, "Not Found")).toMatchObject({ kind: "connection", facts: { status: 404 } });
});

test("no quoted text holds the password in any form, and a long one is not looked through", () => {
  for (const secret of [PASSWORD, BASIC, encodeURIComponent(PASSWORD), JSON.stringify(PASSWORD).slice(1, -1)]) {
    const said = [
      failureOf({ words: `no ${secret} here`, at: 0 }, FORMS).message,
      plain(403, `Forbidden ${secret}`).message,
      quotedText(secret, FORMS),
    ];
    for (const each of said) expect(each).not.toContain(secret);
  }
  expect(quotedText("\\".repeat(15 * 1_048_576), FORMS)).toBe(
    "(the server's text is longer than 64 KiB and is not shown)",
  );
  expect(quotedText("x".repeat(60_000), FORMS)).toHaveLength(2_000);
});
