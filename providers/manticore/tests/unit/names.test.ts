import { expect, test } from "bun:test";
import { isName, nameOf } from "../../src/names";

test.each(["types", "1st", "ünï", "_a", "select", "cluster:posts", "@x", "表"])("%s stands in backticks", (name) => {
  expect(isName(name)).toBe(true);
  expect(nameOf([name])).toBe(`\`${name}\``);
});

test.each([
  [["a`b"]],
  [["a.b"]],
  [["t.@x"]],
  [["a b"]],
  [["a\nb"]],
  [["a;b"]],
  [["a'b"]],
  [[""]],
  [[]],
  [["a", "b"]],
  [["x".repeat(256)]],
])("%j is refused before anything is sent", (path) => {
  expect(() => nameOf(path)).toThrow("Nothing was sent.");
});

test("a long name and one with signs that do not show are shown safely", () => {
  const shown = (name: string): string => {
    try {
      return nameOf([name]);
    } catch (error) {
      return (error as Error).message;
    }
  };
  expect(shown("`".repeat(5_000)).length).toBeLessThan(200);
  expect(shown("a\u202e\u0000`")).not.toMatch(/[\u202e\u0000]/);
});
