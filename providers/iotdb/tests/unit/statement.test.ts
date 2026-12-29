/** The one walk over a statement's code in each model, and the text that is sent for what the editor holds. */
import { describe, expect, test } from "bun:test";
import type { Dialect } from "../../src/connection-options";
import { readStatement, type Token, tokensOf } from "../../src/statement";

const shown = (text: string, dialect: Dialect): string[] =>
  [...tokensOf(text, dialect)].map((token: Token) => {
    if (token.kind === "literal") return "'";
    return "text" in token ? `${token.kind[0]}:${token.text}` : token.kind;
  });
const MODELS = ["tree", "table"] as const;

describe("tokens", () => {
  test.each<readonly [string, readonly string[], readonly string[]]>([
    ["a `b``;c` d", ["w:a", "n:b`;c", "w:d"], ["w:a", "'", "w:d"]],
    ['a "b"";c" d', ["w:a", "'", "w:d"], ["w:a", 'n:b";c', "w:d"]],
    // A backslash is a character like another inside quotes.
    ["'a\\';b", ["'", "semicolon", "w:b"], ["'", "semicolon", "w:b"]],
    ["'a'';b' c", ["'", "w:c"], ["'", "w:c"]],
    ["a -- b;\nc", ["w:a", "comment", "w:c"], ["w:a", "comment", "w:c"]],
    ["a /* b; /* c */ d", ["w:a", "comment", "w:d"], ["w:a", "comment", "w:d"]],
    ["a[;]b", ["w:a", "s:[", "semicolon", "s:]", "w:b"], ["w:a", "s:[", "semicolon", "s:]", "w:b"]],
    ["root.温度.s1", ["w:root", "s:.", "w:温度", "s:.", "w:s1"], ["w:root", "s:.", "w:温度", "s:.", "w:s1"]],
    ["a $$b;$$", ["w:a", "w:$$b", "semicolon", "w:$$"], ["w:a", "s:$", "s:$", "w:b", "semicolon", "s:$", "s:$"]],
    ["'open", ["o:'"], ["o:'"]],
    ["a /* open", ["w:a", "o:/*"], ["w:a", "o:/*"]],
  ])("%s", (text, tree, table) => {
    expect(shown(text, "tree")).toEqual([...tree]);
    expect(shown(text, "table")).toEqual([...table]);
  });
});

describe("what is sent", () => {
  const sent = (text: string, dialect: Dialect): string => {
    const answer = readStatement(text, dialect);
    if ("refusal" in answer) throw new Error(answer.refusal);
    return answer.sent;
  };

  test.each([
    "select a from root.b",
    "select ';' from b",
    "select a from b where c = 'open",
    "used",
    "set ttl to root.a 1",
  ])("is %s as it was typed", (text) => {
    for (const dialect of MODELS) expect(sent(text, dialect)).toBe(text);
  });

  test("has a space for each semicolon at the end, in both models", () => {
    for (const dialect of MODELS) {
      expect(sent("select 1;", dialect)).toBe("select 1 ");
      expect(sent("select 1 ; ;\n", dialect)).toBe("select 1    \n");
    }
  });

  test("has space of the same length for a comment of the tree model, line breaks kept", () => {
    expect(sent("select a -- the first;\n, b /* x\r\n; */ from root.c", "tree")).toBe(
      `select a${" ".repeat(14)}\n, b     \r\n     from root.c`,
    );
    expect(sent("select a -- x\n;", "table")).toBe("select a -- x\n ");
    expect(sent("select '-- x', `/* y */` from root.c", "tree")).toBe("select '-- x', `/* y */` from root.c");
    for (const text of ["select 1 --", "select 1 -- ", "select 1 --\t2"]) {
      expect(sent(text, "tree")).toHaveLength(text.length);
    }
  });
});

describe("nothing is sent", () => {
  const refusal = (text: string, dialect: Dialect): string => {
    const answer = readStatement(text, dialect);
    if ("sent" in answer) throw new Error(`${text} is sent`);
    expect(answer.refusal).toEndWith("Nothing was sent.");
    return answer.refusal;
  };

  test("for a text without a statement, and for a second one", () => {
    for (const dialect of MODELS) {
      for (const text of ["", " \n\t", ";", "-- x", "/* x */ ; "]) {
        expect(refusal(text, dialect)).toContain("holds no statement");
      }
      for (const text of ["select 1; select 2", "select 1;select 2;", ";select 1", "select 1; ''", "select [;] 1"]) {
        expect(refusal(text, dialect)).toContain("one statement at a time");
      }
    }
  });

  test("for two minus signs of the tree model that the editor shows as a comment", () => {
    for (const text of ["select 1--1 from root.a", "select 1 --(1)"]) {
      expect(refusal(text, "tree")).toContain("is two minus signs");
      expect(readStatement(text, "table")).toEqual({ sent: text });
    }
  });

  test("for what would end with the session of the table model, or changes the model", () => {
    expect(refusal("use plant", "table")).toContain("USE would not hold for the next one. Write database.table");
    for (const word of ["prepare", "Execute", "deallocate"]) {
      expect(refusal(`/* x */ ${word} x`, "table")).toContain(`${word.toUpperCase()} would not hold`);
    }
    for (const dialect of MODELS) {
      expect(refusal("SET sql_dialect = tree", dialect)).toContain("The connection type decides the model.");
    }
    expect(readStatement("use plant", "tree")).toEqual({ sent: "use plant" });
  });

  test("for more than a mebibyte", () => {
    const most = `select '${"é".repeat(524_283)}x'`;
    expect(Buffer.byteLength(most)).toBe(1_048_576);
    expect(readStatement(most, "tree")).toEqual({ sent: most });
    expect(refusal(`${most} `, "tree")).toContain("has 1,048,577 bytes, and this package sends 1,048,576 at the most");
  });
});

test.each(["(", "/*", "'", "`", '"', "-", "[", "é", "a ", "``", "''", "/**/", "; ", "\n", " "])(
  "64 KiB of %j take no time that grows with the square of their length",
  (part) => {
    const text = `a${part.repeat(Math.floor(65_536 / part.length))}`;
    for (const dialect of MODELS) {
      const started = performance.now();
      readStatement(text, dialect);
      expect(performance.now() - started).toBeLessThan(250);
    }
  },
);
