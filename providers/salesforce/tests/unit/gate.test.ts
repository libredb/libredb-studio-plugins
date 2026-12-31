/**
 * What the editor's text has to be before anything is sent. The clauses that change something are those of the SOQL
 * reference's pages on FOR VIEW and FOR REFERENCE, FOR UPDATE, and UPDATE TRACKING and VIEWSTAT.
 */
import { describe, expect, test } from "bun:test";
import { SalesforceError } from "../../src/errors";
import { readStatement } from "../../src/gate";
import { BRACKET_WORDS, FUNCTIONS } from "../../src/soql-words";
import { READS, REFUSED } from "../helpers/statements";

function refusedFor(text: string): { sentence: string; position: number | undefined } | undefined {
  try {
    readStatement(text);
    return undefined;
  } catch (error) {
    if (!(error instanceof SalesforceError)) throw error;
    expect(error.kind).toBe("refused-before-send");
    return { sentence: error.message, position: error.facts.position };
  }
}

test.each(READS)("%j is sent as it stands", (text) => {
  expect(readStatement(text).statement).toBe(text.trimEnd());
});

test.each(REFUSED.map(([text, sentence, at]) => ({ text, sentence, at })))("$text", ({ text, sentence, at }) => {
  const refused = refusedFor(text);
  expect(refused?.sentence).toContain(sentence);
  expect(refused?.position).toBe(at === undefined ? undefined : text.indexOf(at) + 1);
});

test("one ; and white space at the end are cut, and nothing else", () => {
  expect(readStatement("  SELECT Id FROM Account \n; \t\n").statement).toBe("  SELECT Id FROM Account");
  expect(readStatement("SELECT Id FROM Account WHERE Name = 'a; '").statement).toEndWith("'a; '");
});

test("a refusal names the line and the column, and nothing of the text", () => {
  expect(refusedFor("SELECT Id\r\nFROM Account\rWHERE Name = 'Jane'\n  Doe(1)")?.sentence).toBe(
    "Line 4, column 3: This package does not know this call as a SOQL function.",
  );
});

describe("a clause that changes something", () => {
  const CLAUSES = ["FOR VIEW", "FOR REFERENCE", "FOR UPDATE", "UPDATE TRACKING", "UPDATE VIEWSTAT", "ALL ROWS"];
  const BEFORE = [
    "Account",
    "Account ",
    "Account WHERE A = 'x'",
    "Account WHERE (A = 1)",
    "Account LIMIT 1",
    "Account LIMIT 1 ",
    "Account WITH RecordVisibilityContext (maxDescriptorPerRecord=100)",
  ];
  const SPACES = [" ", "\t", "\n", "\r", "\r\n", "  "];

  test("is refused in every case, behind everything and with every white space", () => {
    for (const clause of CLAUSES) {
      for (const written of [
        clause,
        clause.toLowerCase(),
        clause.replace(/[A-Z]/g, (c, at) => (at % 2 ? c.toLowerCase() : c)),
      ]) {
        for (const before of BEFORE) {
          for (const space of SPACES) {
            const joined = /\w$/.test(before) && !/\d$/.test(before) ? `${before}${space}` : before;
            const text = `SELECT Id FROM ${joined}${written.replace(" ", space)}`;
            expect({ text, refused: refusedFor(text) !== undefined }).toEqual({ text, refused: true });
            const nested = `SELECT Id, (${text}) FROM Account`;
            expect({ nested, refused: refusedFor(nested) !== undefined }).toEqual({ nested, refused: true });
          }
        }
      }
    }
  });

  test("is refused inside the brackets of a clause as well", () => {
    for (const clause of CLAUSES) {
      for (const inside of [clause, `maxDescriptorPerRecord=100 ${clause}`, `maxDescriptorPerRecord=100${clause}`]) {
        const text = `SELECT Id FROM Account WITH RecordVisibilityContext (${inside})`;
        expect({ text, refused: refusedFor(text) !== undefined }).toEqual({ text, refused: true });
      }
    }
  });

  test("is a name in a path, and a text in quotes", () => {
    for (const name of ["For", "Update", "All"]) {
      expect(
        refusedFor(`SELECT Owner.${name}, a.${name}.Name FROM Account a WHERE N = '${name} View'`),
      ).toBeUndefined();
    }
  });
});

test("each listed function is a call in both cases, and each word before a bracket calls nothing", () => {
  expect(FUNCTIONS).toHaveLength(27);
  for (const name of FUNCTIONS) {
    for (const written of [name.toLowerCase(), name.toUpperCase()]) {
      expect(refusedFor(`SELECT ${written} (Id) FROM Account`)).toBeUndefined();
      expect(refusedFor(`SELECT ${written}x(Id) FROM Account`)?.sentence).toContain("does not know this call");
    }
  }
  for (const word of BRACKET_WORDS) expect(refusedFor(`SELECT Id FROM A ${word.toLowerCase()} (x)`)).toBeUndefined();
});

test("a text of 100,000 characters is read, and a longer one is not looked at", () => {
  const text = `SELECT Id FROM Account WHERE Name = '${"x".repeat(99_962)}'`;
  expect(text).toHaveLength(100_000);
  expect(refusedFor(text)).toBeUndefined();
  expect(refusedFor(`${text} `)?.sentence).toBe(
    "This statement is longer than 100,000 characters, the most Salesforce takes.",
  );
});

test("100,000 characters of each awkward sign are read within a second", async () => {
  const module = JSON.stringify(new URL("../../src/gate.ts", import.meta.url).href);
  const program = `
    const { readStatement } = await import(${module});
    const took = {};
    for (const sign of ["'", "\\\\", "''", "\\\\'", "(", ")", "()", "1", "1-", "a", "a.", ".", ";", "/", "-", " ", "for ", "'x',", "\\n", "1:", "\\u00e9", "*"]) {
      for (const before of ["SELECT ", "SELECT Id FROM A WHERE N = '"]) {
        const text = (before + sign.repeat(100000)).slice(0, 100000);
        const started = performance.now();
        try { readStatement(text); } catch {}
        took[JSON.stringify(before + sign)] = performance.now() - started;
      }
    }
    process.stdout.write(JSON.stringify(Object.entries(took).filter(([, ms]) => ms > 1000)));
  `;
  const child = Bun.spawn([process.execPath, "-e", program], { stdout: "pipe", stderr: "inherit", timeout: 60_000 });
  const [slow, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect({ slow, exitCode }).toEqual({ slow: "[]", exitCode: 0 });
}, 70_000);
