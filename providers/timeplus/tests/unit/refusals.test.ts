/** What an error of the server becomes, by its number, and that no password in its words is repeated. */
import { describe, expect, test } from "bun:test";
import type { TimeplusError } from "../../src/errors";
import { errorOf, failureOf, overTime, type RefusalContext, refusalOf } from "../../src/refusals";
import { captured, captures, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { exceptionText } from "../helpers/fake-server";

const CONTEXT: RefusalContext = { secretForms: [PASSWORD, BASIC], signedIn: true };
const running = (kind: "read" | "insert" | "other", mayChange = true): RefusalContext => ({
  ...CONTEXT,
  run: { kind, seconds: 17, mayChange },
});
const said = (code: number, words: string, context = CONTEXT): TimeplusError => failureOf({ code, words }, context);

describe.each(VERSIONS)("the captured errors of Proton %s", (version) => {
  const refused = (name: string, bare = false): TimeplusError => {
    const { status, text } = captured(version, name, { bare });
    return refusalOf({ status, text }, running("read"));
  };

  test("are each read with their number", () => {
    const failed = captures(version).filter(({ status }) => status !== 200);
    expect(failed.length).toBeGreaterThan(5);
    for (const { text } of failed) expect(errorOf(text)?.code).toBeGreaterThan(0);
  });

  test("become a sentence without the number and the version", () => {
    expect(refused("no table")).toMatchObject({ kind: "query", message: "Stream default.nowhere doesn't exist." });
    expect(refused("unknown setting")).toMatchObject({ kind: "query", message: "Unknown setting nope." });
    expect(refused("no column").message).toStartWith("Missing columns: 'nope' while processing query");
    expect(refused("set outside a session")).toMatchObject({
      kind: "query",
      message:
        "Proton keeps no session over HTTP, so SET and USE have no effect. Write SETTINGS at the end of the statement, or the database in front of the name.",
    });
  });

  test("a mistake in the text has its place, and a long list of what could stand there is left out", () => {
    const first = refused("syntax");
    expect(first).toMatchObject({ kind: "query", facts: { code: 62, at: 1 } });
    expect(first.message).toBe("Syntax error: failed at position 1 ('SELEC'): SELEC 1.");
    // In bytes, of which the letter before it has two.
    expect(refused("syntax behind").facts.at).toBe(24);
  });

  test("a read of new rows by a user that may change nothing names what to do", () => {
    expect(refused("SELECT device FROM v_live", true)).toMatchObject({
      kind: "permission",
      message:
        "A read of new rows needs a setting that a read-only connection cannot change. Read the stream without query_mode, or turn off Read-only.",
    });
  });
});

test.each([
  // As 3.0.33 answers a read of a dictionary whose source is not there.
  [
    "Poco::Exception. Code: 1000, e.code() = 111, Connection refused (version 3.0.33)\n",
    { code: 1000, message: "Connection refused." },
  ],
  [
    "std::exception. Code: 1001, type: std::length_error, e.what() = too long (version 3.0.33)\n",
    { code: 1001, message: "too long." },
  ],
])("an error of a library under the server keeps its words: %s", (text, { code, message }) => {
  // How far the statement had come, such an error does not say.
  const facts = { code, unsettled: true };
  expect(refusalOf({ status: 500, text }, CONTEXT)).toMatchObject({ kind: "database", message, facts });
});

describe("the numbers the package knows", () => {
  test("a refused sign-in", () => {
    expect(said(516, "default: Authentication failed")).toMatchObject({
      kind: "authentication",
      message: "The server refused the user name or the password.",
    });
    expect(said(516, "x", { ...CONTEXT, signedIn: false }).message).toBe(
      "The server asks for a user name and a password.",
    );
  });

  test("a setting that may not be changed", () => {
    const words = "Cannot modify 'max_threads' setting in readonly mode";
    expect(said(164, words)).toMatchObject({
      kind: "permission",
      message: "A read-only connection cannot change the setting max_threads. Leave it out.",
    });
    expect(said(164, "Cannot modify 'query_mode' setting in readonly mode", running("read", false)).message).toEndWith(
      "or use a user that may change settings.",
    );
    expect(said(164, "Cannot execute query in readonly mode").message).toBe(
      "The server refuses this on a read-only connection.",
    );
  });

  test("a right that is missing, a stop, and anything else", () => {
    expect(said(497, "studio: Not enough privileges")).toMatchObject({
      kind: "permission",
      message: "This user may not do that: studio: Not enough privileges.",
    });
    expect(said(394, "Query was cancelled")).toMatchObject({
      kind: "cancelled",
      message: "Somebody stopped the statement on the server.",
    });
    expect(said(9_999, "Something new!")).toMatchObject({
      kind: "query",
      message: "Something new!",
      facts: { code: 9_999 },
    });
  });
});

describe("a statement that is out of time", () => {
  const at = (source: string) => `Timeout exceeded: elapsed 17 seconds, maximum: 17: While executing ${source}`;

  test("says of a read what it was waiting for", () => {
    expect(said(159, at("StreamingStoreSource"), running("read"))).toMatchObject({
      kind: "timeout",
      facts: { code: 159, waited: true },
      message:
        "The read had not ended after 17 seconds and was stopped. It waits for new rows, because the text or a view in it says query_mode = 'streaming'.",
    });
    for (const words of [at("LogStream"), at("Random"), ""]) {
      expect(overTime(words, running("read").run)).toBe(
        "The read had not ended after 17 seconds and was stopped. It may wait for new rows: look for query_mode = 'streaming' in the text and in the views and external streams it reads.",
      );
    }
    expect(said(159, at("NumbersMt"), running("read"))).toMatchObject({
      facts: { code: 159 },
      message: "The statement took longer than its time and was stopped.",
    });
    expect(said(159, at("NumbersMt")).facts.waited).toBeUndefined();
  });

  test("says of an INSERT what stays", () => {
    expect(overTime("", { kind: "insert", seconds: 1, mayChange: true })).toBe(
      "The INSERT had not ended after 1 second and was stopped. Rows it had stored by then stay.",
    );
    expect(overTime("", undefined)).toBe("The statement took longer than its time and was stopped.");
    expect(overTime("", running("other").run)).toBe("The statement took longer than its time and was stopped.");
  });
});

describe("the words of the server", () => {
  test("hold no password, whole or in the header", () => {
    for (const secret of [PASSWORD, BASIC]) {
      const { message } = said(36, `There is '${secret}' in it`);
      expect(message).not.toContain(secret);
    }
  });

  test("are cut, and read quickly however long", () => {
    const began = performance.now();
    const { message } = said(62, `Syntax error: failed at position 9 ${"('".repeat(262_144)}`);
    expect(message.length).toBeLessThan(2_100);
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  test("keep their own brackets, and lose the name of the error alone", () => {
    const text = exceptionText(36, "It says (NOT_THIS) and (that)", "BAD_ARGUMENTS");
    expect(errorOf(text)).toEqual({ code: 36, words: "It says (NOT_THIS) and (that)" });
    expect(errorOf("Code: 36. DB::NetException: a (version 3.0.33)\n")).toEqual({ code: 36, words: "a" });
    expect(errorOf("Code 36: a")).toBeUndefined();
  });
});

test("an answer that is no error of Proton is told by its status", () => {
  const by = (status: number) => refusalOf({ status, text: "<html>" }, CONTEXT);
  expect(by(403)).toMatchObject({ kind: "permission" });
  expect(by(401).message).toBe("The server, or a proxy in front of it, refuses this with HTTP 401.");
  expect(by(502)).toMatchObject({ kind: "database", facts: { unsettled: true } });
  expect(by(404)).toMatchObject({ kind: "connection", message: "The server answered HTTP 404. Check Host and Port." });
});
