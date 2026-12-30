/** The gate of a read-only connection: what it knows as a read, and that everything else is refused. */
import { describe, expect, test } from "bun:test";
import functions from "../fixtures/functions.json" with { type: "json" };
import statements from "../fixtures/statements.json" with { type: "json" };
import { GRAMMAR_WORDS, readsOf } from "../../src/functions";
import { refuseWrite } from "../../src/read-only";

const RELEASE = "2026.2.0";
const gate = (text: string, release = RELEASE) => refuseWrite(true, text, release);

describe("a read is sent", () => {
  test.each(statements.reads)("%s", (text) => {
    expect(gate(text)).toBeUndefined();
  });

  test("the functions are those of the reference", () => {
    expect([...readsOf("")].toSorted()).toEqual(functions.every);
    expect([...readsOf(RELEASE)].filter((name) => !functions.every.includes(name))).toEqual(functions.since2026);
  });

  test("every function of the lists, and every word of the grammar", () => {
    const names = [...readsOf(RELEASE), ...GRAMMAR_WORDS];
    expect(names.length).toBeGreaterThan(300);
    for (const name of names) expect([name, gate(`select ${name} (a) from t`)]).toEqual([name, undefined]);
  });
});

const WRITES = [..."INTO IMPORT EXPORT EXECUTE INSERT UPDATE DELETE MERGE CREATE DROP ALTER GRANT TRUNCATE".split(" ")];

describe("a word that writes is refused anywhere in code", () => {
  test.each(WRITES)("%s", (word) => {
    for (const written of [word, word.toLowerCase()]) {
      for (const text of [
        `${written} x`,
        `(${written} x)`,
        `with a as (select 1) ${written} x`,
        `select 1 ${written} x`,
        `select * from (${written} from x)`,
        `select 1${written} x`,
        `select a.${written} from t`,
        `select 1 /* */${written}/* */ x`,
        `explain virtual select ${written} x`,
        `desc ${written}`,
      ]) {
        const refusal = gate(text);
        expect([text, refusal]).toEqual([text, expect.stringContaining("this connection is read-only")]);
        expect(refusal).toEndWith("Nothing was sent.");
      }
      for (const text of [`select '${written} x'`, `select "${written}", [${written}]`, `select 1 -- ${written}`]) {
        expect([text, gate(text)]).toEqual([text, undefined]);
      }
    }
  });

  test("also in letters the server takes for its own", () => {
    for (const text of ["select * ıNTO table x from t", "ınsert ınto t values (1)"]) {
      expect(gate(text)).toContain("is not a read this package knows");
    }
    expect(gate("ſelect 1")).toBeUndefined();
  });

  test("a sign the server takes as space between words is not placed", () => {
    for (const space of "\u000B\u000C\u0085\u00A0\u1680\u180E\u2000\u2005\u200A\u2028\u2029\u202F\u205F\u3000") {
      expect(gate(`select 1${space}as x`)).toContain("cannot place");
      expect(gate(`select 1${space}into table x from t`)).toContain("cannot place");
    }
  });

  test("a letter beside ASCII is one of ASCII where its capital is that letter, and nowhere else", () => {
    const formsOf = (letter: string): Set<string> =>
      new Set(
        [letter, letter.toUpperCase(), letter.toLowerCase()].flatMap((form) => [form, form.normalize("NFKD")]).slice(1),
      );
    const letters: (readonly [letter: string, forms: readonly string[]])[] = [];
    for (let point = 0x80; point < 0x20_000; point += 1) {
      const letter = String.fromCodePoint(point);
      if (!/[\p{L}\p{Nl}]/u.test(letter)) continue;
      const forms = [...formsOf(letter)].flatMap((form) => /^[A-Za-z]+/.exec(form)?.[0].toUpperCase() ?? []);
      if (forms.length > 0) letters.push([letter, [...new Set(forms)]]);
    }
    for (const letter of "\u0131\u017F\u212A\uFF29\u00DF\uFB02\uFB06\u0130\u00C9") {
      expect(letters.map(([known]) => known)).toContain(letter);
    }
    const words = ["INTO", "IMPORT", "EXPORT", "EXECUTE", "INSERT", "UPDATE", "DELETE", "MERGE", "CREATE", "DROP"];
    const writes = [...words, "ALTER", "GRANT", "TRUNCATE"];
    const calls = [
      "FLOOR",
      "ST_AREA",
      "ST_CROSSES",
      "FIRST_VALUE",
      "ST_BUFFER",
      "RANK",
      "ADD_DAYS",
      "JSON_VALUE",
      "MIN",
    ];
    const wrong: string[] = [];
    for (const [letter, forms] of letters) {
      const isOfAscii = letter === "\u0131" || letter === "\u017F";
      for (const word of [...writes, ...calls]) {
        for (const form of forms) {
          if (!word.includes(form)) continue;
          const written = word.replace(form, letter);
          const isRefused = gate(`select 1 ${written}${calls.includes(word) ? "(1)" : ""}`) !== undefined;
          if (isRefused !== (writes.includes(word) ? isOfAscii : !isOfAscii)) wrong.push(written);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  test("a letter that has two in capitals keeps a name from being the server's own", () => {
    for (const call of ["\uFB02oor", "\uFB06_area", "st_cro\u00DFes", "\uFB01rst_value"]) {
      expect([call, gate(`select ${call}(1)`)]).toEqual([
        call,
        expect.stringContaining("this connection is read-only"),
      ]);
    }
  });
});

test.each(
  "COMMENT RENAME KILL FLUSH PRELOAD RECOMPRESS REORGANIZE SET OPEN CLOSE LOCK REVOKE CALL EXPLAIN PROFILE ENFORCE BEGIN DECLARE USE SHOW IMPERSONATE"
    .split(" ")
    .map((word) => [word] as const),
)("the first word %s starts no read", (word) => {
  for (const text of [`${word} x`, `${word}`, `(${word} x)`, `/* a */ ${word} select 1`]) {
    expect(gate(text)).toStartWith(`${word} is not a read this package knows`);
  }
});

test.each(["(desc t)", "(explain virtual select 1)", "explain select 1", "explain virtual desc t", "explain virtual"])(
  "%s is no read",
  (text) => {
    expect(gate(text)).toContain("is not a read this package knows");
  },
);

describe("a call", () => {
  test.each(statements.calls)("$text names $name, which is not known", ({ text, name }) => {
    expect(gate(text)).toBe(
      `This text calls ${name}, which this package does not know as a read, and this connection is read-only. Nothing was sent.`,
    );
  });

  test("with a list of names is a common table only where its query follows", () => {
    for (const text of [
      "with mine(x) select 1",
      "with a as (select 1), mine(x) select 1",
      "with mine(x) as select 1",
    ]) {
      expect(gate(text)).toContain("calls mine");
    }
  });

  test("behind a closed parenthesis or a sign it does not stand behind", () => {
    for (const text of ["select (mine)(1)", "select mine.(1)", "select ?(1)", "select {d 'a'}(1)", "select a:(1)"]) {
      expect(gate(text)).toContain("in front of a (");
    }
  });

  test("of a function a release has got is one only from that release on", () => {
    for (const name of ["last_day", "dayofweek", "width_bucket"]) {
      expect(gate(`select ${name}(d)`, "2026.1.0")).toBeUndefined();
      for (const release of ["2025.1.4", "8.29.1", "7.1.0", ""]) {
        expect(gate(`select ${name}(d)`, release)).toContain(`calls ${name}`);
      }
    }
  });
});

describe("a text the package cannot place", () => {
  test.each([
    "\u00a0",
    "\u2003",
    "\u3000",
    "\u2028",
    "\ufeff",
    "\u200b",
    "$",
    "#",
    "@",
    "&",
    "`",
    "\\",
    "~",
    "\f",
    "_",
  ])("with %j in its code", (character) => {
    expect(gate(`select *${character}from t`)).toContain("this package cannot place");
    expect(gate(`select '${character}', "${character}" /* ${character} */`)).toBeUndefined();
  });

  test.each(["select 'a", 'select "a', "select [a", "select /* a"])("without an end: %s", (text) => {
    expect(gate(text)).toContain("without an end");
  });

  test("with a second statement", () => {
    expect(gate("select 1; select 2")).toContain("a second statement");
    expect(gate("select 1;;")).toContain("a second statement");
    expect(gate("select 1 ; -- end")).toBeUndefined();
  });

  test("with nothing in it", () => {
    expect(gate("/* a */")).toStartWith("The editor holds no statement.");
    expect(gate(";")).toContain("is not a read this package knows");
  });
});

test("a sentence repeats at most eighty characters of a word, and none that is not drawn", () => {
  const refusal = gate(`select ${"x".repeat(5_000)}(1)`)!;
  expect(refusal).toContain(`${"x".repeat(80)}...`);
  expect(refusal.length).toBeLessThan(250);
  expect(gate('select "a\u202eb"(1)')).toContain("a\\u202eb");
});

test("a connection that writes sends everything", () => {
  expect(refuseWrite(false, "drop table t", RELEASE)).toBeUndefined();
});
