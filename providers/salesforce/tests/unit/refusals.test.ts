/**
 * What an answer other than a success is told as: the REST guide's list of status codes and error codes, the token
 * endpoint's list, and the statement in an error's words, which is taken out before one of them is shown.
 */
import { describe, expect, test } from "bun:test";
import { isSessionOver, type RefusalContext, refusalOf, tokenRefusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import errors from "../fixtures/documented/errors.json";
import { CONSUMER_KEY, CONSUMER_SECRET } from "../helpers/credentials";

const context = (over: Partial<RefusalContext> = {}): RefusalContext => ({
  operation: "query",
  statement: "SELECT Id FROM Account",
  secretForms: [],
  ...over,
});
const body = (errorCode: string, message = "a message") => [{ errorCode, message }];
const V = "This org no longer serves version 67.0 of the API. The package needs an update.";
const NOT_SALESFORCE = "The address did not answer as the Salesforce API does.";
const DOWN = "Salesforce is not available at the moment, perhaps for maintenance.";
const LONG =
  "This statement is too long for one request. Shorten a list in WHERE, or select its values with a query of their own.";

describe("an answer of the API", () => {
  test.each<[number, unknown, Partial<RefusalContext>, string, string]>([
    [
      401,
      body("INVALID_SESSION_ID"),
      {},
      "authentication",
      "Salesforce gave a token and its API does not take it. Look first whether the app's OAuth settings have the scope Manage user data via APIs (api).",
    ],
    [
      403,
      body("REQUEST_LIMIT_EXCEEDED"),
      {},
      "query",
      "The org has used up its API calls, or runs too many long requests at once. Nothing was read. The count covers the last 24 hours.",
    ],
    [403, body("API_DISABLED_FOR_ORG"), {}, "permission", "The API is not enabled for this org or this user."],
    [403, body("API_CURRENTLY_DISABLED"), {}, "permission", "The API is not enabled for this org or this user."],
    [403, body("FORBIDDEN"), {}, "permission", "The user this app runs as may not do this."],
    [400, body("INSUFFICIENT_ACCESS"), {}, "permission", "The user this app runs as may not do this."],
    [
      404,
      body("NOT_FOUND"),
      { operation: "describe", statement: undefined },
      "query",
      "The org has no such object, or the user may not see it.",
    ],
    [
      400,
      body("QUERY_TIMEOUT"),
      {},
      "timeout",
      "Salesforce stopped the query after its two minutes. Filter on an indexed field.",
    ],
    [
      400,
      body("INVALID_QUERY_LOCATOR"),
      { operation: "more" },
      "query",
      "Salesforce no longer holds the rest of this result. Run the statement again.",
    ],
    [410, undefined, {}, "connection", V],
    [404, body("NOT_FOUND"), { operation: "root" }, "connection", V],
    [414, undefined, {}, "query", LONG],
    [431, "<html>", {}, "query", LONG],
    [420, undefined, {}, "connection", "Salesforce has no org at this My Domain."],
    [
      500,
      body(
        "UNKNOWN_EXCEPTION",
        "An unexpected error occurred. Please include this ErrorId if you contact support: 1234567890-12345 (-987)",
      ),
      {},
      "connection",
      "Salesforce failed to answer. Its error number may help Salesforce's support: 1234567890-12345.",
    ],
    [500, undefined, {}, "connection", "Salesforce failed to answer."],
    [502, "<html>", {}, "connection", DOWN],
    [503, body("SERVER_UNAVAILABLE"), {}, "connection", DOWN],
    [429, "<html>", {}, "connection", DOWN],
    [429, body("TOO_MANY"), {}, "connection", DOWN],
    [400, undefined, {}, "connection", NOT_SALESFORCE],
    [403, undefined, {}, "connection", NOT_SALESFORCE],
    [404, { error: "x" }, {}, "connection", NOT_SALESFORCE],
    [200 + 4, [], {}, "connection", NOT_SALESFORCE],
    [
      400,
      body("INVALID_TYPE", "sObject type 'Nope' is not supported."),
      {},
      "query",
      "sObject type 'Nope' is not supported.",
    ],
    [400, body("MALFORMED_QUERY", ""), {}, "query", "Salesforce refused the query (MALFORMED_QUERY)."],
    [400, body("not a code", "Words."), {}, "query", "Words."],
  ])("%i %j is told", (status, answered, over, kind, message) => {
    const refusal = refusalOf(status, answered, context(over));
    expect({ kind: refusal.kind as string, message: refusal.message }).toEqual({ kind, message });
    const [entry] = Array.isArray(answered) ? answered : [];
    expect(refusal.facts.code).toBe(/^[A-Z_]+$/.test(entry?.errorCode) ? entry.errorCode : undefined);
  });
});

describe("an answer of the token endpoint", () => {
  const REFUSED =
    "Salesforce refused the sign-in. The app's flow may be off, or the Run As user may be locked, or kept out by login hours or an IP range.";
  test.each<[number, unknown, string, string]>([
    [
      400,
      { error: "invalid_client_id", error_description: "client identifier invalid" },
      "authentication",
      "Salesforce does not know this Consumer Key at this My Domain.",
    ],
    [
      400,
      { error: "invalid_client", error_description: "invalid client credentials" },
      "authentication",
      "Salesforce refused the Consumer Secret.",
    ],
    [
      400,
      { error: "invalid_grant", error_description: "no client credentials user enabled" },
      "authentication",
      "The app has no user to run as. In its Policies, tick Enable Client Credentials Flow and enter a Run As user.",
    ],
    [
      400,
      { error: "invalid_grant", error_description: "request not supported on this domain" },
      "authentication",
      REFUSED,
    ],
    [400, { error: "invalid_grant", error_description: 7 }, "authentication", REFUSED],
    [400, {}, "connection", NOT_SALESFORCE],
    [404, undefined, "connection", NOT_SALESFORCE],
    [420, undefined, "connection", "Salesforce has no org at this My Domain."],
    [500, undefined, "connection", "Salesforce failed to answer."],
    [503, undefined, "connection", DOWN],
    [429, "<html>", "connection", DOWN],
  ])("%i %j is told", (status, answered, kind, message) => {
    const refusal = tokenRefusalOf(status, answered);
    expect({ kind: refusal.kind as string, message: refusal.message }).toEqual({ kind, message });
    expect(refusal.message).not.toContain("identifier invalid");
  });
});

test("a session is over with 401 and its code alone", () => {
  expect(isSessionOver(401, body("INVALID_SESSION_ID"))).toBe(true);
  expect(isSessionOver(403, body("INVALID_SESSION_ID"))).toBe(false);
  expect(isSessionOver(401, body("OTHER"))).toBe(false);
  expect(isSessionOver(401, { errorCode: "INVALID_SESSION_ID" })).toBe(false);
});

/** What Salesforce's words are shown as, for a statement somebody ran. */
const shown = (statement: string, message: string, forms: readonly string[] = []) => {
  const { message: words, facts } = refusalOf(
    400,
    body("MALFORMED_QUERY", message),
    context({ statement, secretForms: forms }),
  );
  return { words, position: facts.position };
};

describe("the statement in an error's words", () => {
  test.each(errors)("leaves what is said in $errorCode: $message", ({ message, statement }) => {
    // What stands behind the place is Salesforce's own sentence, and all of it where there is no place.
    const said = message.slice(message.lastIndexOf("\n") + 1);
    const { words, position } = shown(statement ?? "SELECT Id FROM Account", message);
    expect(words).toBe(said);
    const column = /Column:(\d+)/.exec(message)?.[1];
    expect(position).toBe(column === undefined ? undefined : Number(column));
  });

  test("goes with everything up to the place Salesforce names, which marks the statement", () => {
    const statement = "SELECT Id FROM Account\nWHERE Name = 'Jane Doe' AND Foo = 1";
    const said =
      "\nWHERE Name = 'Jane Doe' AND Foo = 1\n                            ^\nERROR at Row:2:Column:29\nNo such column 'Foo' on entity 'Account'. If you are attempting to use a custom field, be sure to append the '__c' after the custom field name.";
    const { words, position } = shown(statement, said);
    expect(words).toStartWith("No such column 'Foo' on entity 'Account'.");
    expect(words).not.toContain("Jane");
    expect(statement.slice((position as number) - 1)).toStartWith("Foo = 1");
  });

  test("goes from an answer without a place as well", () => {
    const statement = "SELECT Id FROM Contact\nWHERE Email = 'jane.doe@example.org'";
    expect(shown(statement, "WHERE Email = 'jane.doe@example.org'\n^\nunexpected end")).toEqual({
      words: "^ unexpected end",
      position: undefined,
    });
  });

  test.each([
    ["Name = Doe", "unexpected token: 'Doe'", "unexpected token: '...'"],
    ["Name = Doe", "unexpected token: Doe", "unexpected token: '...'"],
    ["Name = Jane Doe AND Id != null", "unexpected token: 'Doe'", "unexpected token: '...'"],
    ["Name = 'O'Brien AND Id != null", "unexpected token: 'Brien'", "unexpected token: '...'"],
    ["Name LIKE Li", "unexpected token: 'Li'", "unexpected token: '...'"],
    ["Phone IN (5550100, 5550199)", "unexpected token: 5550199", "unexpected token: '...'"],
    ["Tags__c INCLUDES (Secret)", "Bind variable Secret is not known", "Bind variable '...' is not known"],
    // A word is taken out as a whole, and a name that stands where no value does is left.
    [
      "Name = the AND Nmae = 1",
      "No such column 'Nmae' on another entity there",
      "No such column 'Nmae' on another entity there",
    ],
    ["Id IN (SELECT Nmae FROM Contact)", "No such column 'Nmae'", "No such column 'Nmae'"],
    ["Name = 'x' ORDER BY Nmae", "No such column 'Nmae'", "No such column 'Nmae'"],
    ["Name = null", "must not be null", "must not be null"],
    ["Name = 'x' LIMIT ten", "unexpected token: 'ten'", "unexpected token: 'ten'"],
  ])("loses a word without quotes that stands where a value does: %s", (condition, message, words) => {
    expect(shown(`SELECT Id FROM Account WHERE ${condition}`, message).words).toBe(words);
  });

  test.each([
    ["Name LIKE '%ent%'", "No such column 'Foo' on entity 'Account'", "No such column 'Foo' on entity 'Account'"],
    ["Name LIKE 'col%'", "No such column 'Foo'", "No such column 'Foo'"],
    ["Name LIKE '%ent%'", "no ent here, and no %ent%", "no '...' here, and no '...'"],
    ["Name = 'JANE DOE'", "no jane doe, no 'Jane Doe'", "no '...', no '...'"],
    ["Name = 'jos\\u00c9 g\u00f6k'", "no Jos\u00e9 G\u00d6K here", "no '...' here"],
    ["Name = DOE", "unexpected token: Doe", "unexpected token: '...'"],
    ["Name = '+49 (731) [5]'", "no +49 (731) [5] here", "no '...' here"],
    ["Name = '$& a'", "no $& a here", "no '...' here"],
    // No sign stands between words in these scripts, and a sigma is written in two ways at the end of a word.
    [
      "Name = '\u7530\u4e2d\u592a\u90ce'",
      "\u9805\u76ee\u306b\u7530\u4e2d\u592a\u90ce\u306f",
      "\u9805\u76ee\u306b'...'\u306f",
    ],
    [
      "Name = '\u0e2a\u0e21\u0e0a\u0e32\u0e22'",
      "\u0e04\u0e48\u0e32\u0e2a\u0e21\u0e0a\u0e32\u0e22\u0e44\u0e21\u0e48",
      "\u0e04\u0e48\u0e32'...'\u0e44\u0e21\u0e48",
    ],
    ["Name = '\u039f\u0394\u039f\u03a3'", "no \u039f\u0394\u039f\u03a3.Name", "no '...'.Name"],
    // Each capital keeps its place, and a text that overlaps a part of itself is found.
    ["Name = 'Jane'", "\u0130\u0130\u0130: jane here", "\u0130\u0130\u0130: '...' here"],
    ["Name = '12-12'", "no a12-12-12 here", "no a12-'...' here"],
    // A part of a longer text stays, and so does one behind a letter.
    ["Name = 'Jane'", "no e\u0301jane, no \u{1d400}jane", "no e\u0301jane, no \u{1d400}jane"],
    ["Name = 'Jane Doe'", "unexpected token: Jane", "unexpected token: Jane"],
    ["Name = 'Jane'", "no Janet and no \u00e9jane", "no Janet and no \u00e9jane"],
  ])("loses each text as a whole word, in whatever case: %s", (condition, message, words) => {
    expect(shown(`SELECT Id FROM Account WHERE ${condition}`, message).words).toBe(words);
  });

  test("a message too long to be read is left out before a word of it is looked at", () => {
    const words = shown("SELECT Id FROM A WHERE N = 'Jane Doe'", "'Jane Doe' ".repeat(7_000)).words;
    expect(words).toStartWith("(the server's text was left out");
  });

  test("goes from a message of the most characters read, with the most texts, within three seconds", () => {
    const texts = Array.from({ length: 1_600 }, (_, at) => `'a${at.toString(36).padStart(4, "0")}'`).join(",");
    const statement = `SELECT Id FROM A WHERE N IN (${texts})`;
    const started = performance.now();
    shown(statement, `${statement} `.repeat(4).padEnd(65_536, "a0 "));
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  const VALUES = [
    ["a name", "Jane Doe", "'Jane Doe'"],
    ["a telephone number", "+49 731 5550100", "'+49 731 5550100'"],
    ["an address", "Main Street 7, Ulm", "'Main Street 7, Ulm'"],
    ["a quote", "O'Hara-Smith", "'O\\'Hara-Smith'"],
    ["a backslash", "back\\slash", "'back\\\\slash'"],
    ["a line break", "first\nsecond", "'first\\nsecond'"],
    ["an escape by number", "Jos\u00e9 Garc\u00eda", "'Jos\\u00e9 Garc\\u00EDa'"],
    ["the words of a place", "ERROR at Row:1:Column:1", "'ERROR at Row:1:Column:1'"],
    [
      "a line of the words of a place",
      "x\nERROR at Row:1:Column:1\nJane Doe",
      "'x\\nERROR at Row:1:Column:1\\nJane Doe'",
    ],
    ["a pattern", "%Jane Doe%", "'%Jane Doe%'"],
  ] as const;

  test.each(VALUES)("keeps no value: %s", (_what, value, literal) => {
    const statement = `SELECT Id FROM Contact WHERE Name LIKE ${literal} AND Foo = 1`;
    const place = `ERROR at Row:1:Column:${statement.indexOf("Foo") + 1}`;
    const bare = value.replace(/^%|%$/g, "");
    for (const said of [
      `\n${statement}\n   ^\n${place}\nNo such column 'Foo' on entity 'Contact'.`,
      `\nName LIKE '${value}' AND Foo = 1\n   ^\n${place}\nNo such column 'Foo' on entity 'Contact'.`,
      `invalid value ${literal} for the filter`,
      `invalid value '${value}' for the filter`,
      `invalid value "${value}" for the filter`,
      `invalid value ${bare} for the filter`,
    ]) {
      const { words } = shown(statement, said);
      const parts = value.split(/[\n%]/).filter((part) => part.length >= 3);
      for (const part of [...parts, literal.slice(1, -1)])
        expect({ said, words }).not.toEqual({ said, words: expect.stringContaining(part) });
      expect(words).toMatch(/No such column|for the filter/);
    }
  });

  test("goes where a text of it is a part of the words of a place", () => {
    const statement = "SELECT Id FROM A WHERE N = 'Row' AND M = 'Jane Doe'";
    expect(shown(statement, `\n${statement}\n  ^\nERROR at Row:1:Column:8\nno 'Jane Doe' here`)).toEqual({
      words: "no '...' here",
      position: 8,
    });
  });

  test("marks no place where a value could have written it, or where the statement has none", () => {
    expect(shown("SELECT Id FROM A", "ERROR at Row:1:Column:1\nERROR at Row:1:Column:5\nx").position).toBeUndefined();
    for (const place of ["9:Column:1", "1:Column:99", "0:Column:1", "1:Column:0"]) {
      expect(shown("SELECT Id FROM A", `ERROR at Row:${place}\nx`)).toEqual({ words: "x", position: undefined });
    }
  });

  test("is bounded in what is read and in what is shown, and names no secret", () => {
    expect(shown("SELECT Id FROM A", "y".repeat(1_048_576)).words.length).toBeLessThan(200);
    expect(shown("SELECT Id FROM A", "word ".repeat(5_000)).words).toHaveLength(2_000);
    const token = "00Dexample!a-token-of-this-test";
    const pair = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString("base64");
    const forms = secretForms([CONSUMER_KEY, CONSUMER_SECRET, pair, token]);
    for (const secret of [CONSUMER_KEY, CONSUMER_SECRET, pair, token, encodeURIComponent(token)]) {
      const { words } = shown("SELECT Id FROM A", `refused for ${secret} today`, forms);
      expect(words).not.toContain(secret);
      expect(words).toContain("withheld");
    }
  });

  test("draws nothing that is not seen", () => {
    expect(shown("SELECT Id FROM A", "a\u0000b\u202ec\u200bd\te").words).toBe("a b c d e");
  });
});
