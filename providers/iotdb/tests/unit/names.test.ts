/** A path or a name inside a statement, whatever it holds. */
import { describe, expect, test } from "bun:test";
import { isName, nameValue, parsePath, quotedName, spellPath } from "../../src/names";
import { tokensOf } from "../../src/statement";

describe("a path", () => {
  test.each([
    ["root.ln.wf01", ["root", "ln", "wf01"], "root.ln.wf01"],
    ["root.ln.`a.b`.d1", ["root", "ln", "a.b", "d1"], "root.ln.`a.b`.d1"],
    ["root.`b``q`", ["root", "b`q"], "root.`b``q`"],
    ["root.`it's`.`x\"y`", ["root", "it's", 'x"y'], "root.`it's`.`x\"y`"],
    // The server leaves these bare, and the editor's grammar reads them as more than one word.
    ["root.1a.温度.ü", ["root", "1a", "温度", "ü"], "root.`1a`.`温度`.`ü`"],
    ["root.面积㎡.a\u3000b.x、y", ["root", "面积㎡", "a\u3000b", "x、y"], "root.`面积㎡`.`a\u3000b`.`x、y`"],
    ["root.`1`.`2e3`.`1.5`", ["root", "1", "2e3", "1.5"], "root.`1`.`2e3`.`1.5`"],
    ["root.`*`.`**`.`-- x`.`${x}`", ["root", "*", "**", "-- x", "${x}"], "root.`*`.`**`.`-- x`.`${x}`"],
    ["root.`root`.`time`.`Timestamp`", ["root", "root", "time", "Timestamp"], "root.`root`.`time`.`Timestamp`"],
    ["root.`abc`", ["root", "abc"], "root.abc"],
    ["root", ["root"], "root"],
  ])("%s", (text, nodes, spelled) => {
    expect(parsePath(text)).toEqual(nodes);
    expect(spellPath(nodes)).toBe(spelled);
    expect(parsePath(spelled)).toEqual(nodes);
    // Each node is one word or one quoted name, so nothing in it reaches the statement.
    expect([...tokensOf(spelled, "tree")]).toHaveLength(2 * nodes.length - 1);
  });

  test.each([
    ...["", "ln", "ROOT.a", "root.", ".root", "root..a", "root.*", "root.a.**", "root.a b", "root.a;b", "root.a-b"],
    ...["root.`a", "root.a`", "root.`a`b", "root.``", "root.`a\nb`", "root.`a\0`", "root.'a'", " root", "root.a "],
    `root.${"a".repeat(65_532)}`,
  ])("%# is none", (text) => {
    expect(parsePath(text)).toBeUndefined();
  });

  test("is not written with a node that holds a control character or nothing", () => {
    for (const node of ["", "a\nb", "\0", "a\u0085"])
      expect(() => spellPath(["root", node])).toThrow("Nothing was sent.");
  });

  test("of 64 KiB takes no time that grows with the square of its length", () => {
    for (const part of [".", "`", "``", "a.", "`a`.", "é", "."]) {
      const started = performance.now();
      parsePath(`root.${part.repeat(Math.floor(65_000 / part.length))}`);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });
});

describe("a name of the table model", () => {
  test.each([
    ["pumps", '"pumps"', "'pumps'"],
    ["t a.b", '"t a.b"', "'t a.b'"],
    ['q"q', '"q""q"', "'q\"q'"],
    ["it's", '"it\'s"', "'it''s'"],
    ["a\\'; drop", '"a\\\'; drop"', "'a\\''; drop'"],
    ["-- x", '"-- x"', "'-- x'"],
    ["a\nb", '"a\nb"', "'a\nb'"],
    ["温度", '"温度"', "'温度'"],
  ])("%j is one token as a name and as a value", (name, quoted, value) => {
    expect([quotedName(name), nameValue(name)]).toEqual([quoted, value]);
    expect([...tokensOf(quoted, "table")]).toEqual([{ kind: "name", text: name }]);
    expect([...tokensOf(value, "table")]).toEqual([{ kind: "literal" }]);
  });

  test("is not empty, holds no NUL and is a text", () => {
    for (const name of ["", "a\0b"]) {
      expect(isName(name)).toBe(false);
      expect(() => quotedName(name)).toThrow("Nothing was sent.");
      expect(() => nameValue(name)).toThrow("Nothing was sent.");
    }
    expect([null, undefined, 5, new Uint8Array(1)].map(isName)).toEqual([false, false, false, false]);
  });
});
