/** The USE in front of a text: the place it names, that no character moves, and what is not taken out. */
import { describe, expect, test } from "bun:test";
import { lex } from "../../src/lex";
import type { Scope } from "../../src/names";
import { placeText } from "../../src/use";

const FROM: Scope = { namespace: "shop", database: "live" };

const place = (
  text: string,
  { from = FROM, heldTo = {}, token = false }: { from?: Scope; heldTo?: Scope; token?: boolean } = {},
) => placeText(text, lex(text), { from, heldTo, token });

describe("a leading USE", () => {
  test.each<[string, Scope]>([
    ["USE NS a DB b; RETURN 1", { namespace: "a", database: "b" }],
    ["use database b namespace a; RETURN 1", { namespace: "a", database: "b" }],
    ["USE DB b; RETURN 1", { namespace: "shop", database: "b" }],
    ["USE NS a; RETURN 1", { namespace: "a" }],
    ["USE NS `a b` DB \u27e8c-d\u27e9; RETURN 1", { namespace: "a b", database: "c-d" }],
    ["USE NS `a\\`b` DB `c\\\\d`; RETURN 1", { namespace: "a`b", database: "c\\d" }],
    ["-- where\nUSE /* the */ NS a -- one\n DB b;\nRETURN 1", { namespace: "a", database: "b" }],
    ["USE NS a DB b; 'without its end", { namespace: "a", database: "b" }],
  ])("%j names the place and leaves the rest where it was", (text, scope) => {
    const placed = place(text);
    expect(placed.scope).toEqual(scope);
    expect(placed.text).toHaveLength(text.length);
    const behind = text.lastIndexOf(";") + 1;
    expect(placed.text.slice(0, behind).trim()).toBe("");
    expect(placed.text.slice(behind)).toBe(text.slice(behind));
    expect(placed.text.split("\n")).toHaveLength(text.split("\n").length);
    expect(placed.lexed.tokens).toEqual(lex(text).tokens.filter(({ start }) => start >= behind));
  });

  test.each(["USE NS a", "USE NS a DB b;", "RETURN 1; USE NS a; RETURN 2", "SELECT * FROM a", ""])(
    "%j is not one",
    (text) => {
      const placed = place(text);
      expect(placed.text).toBe(text);
      expect(placed.scope).toBe(FROM);
    },
  );

  test.each([
    "USE; RETURN 1",
    "USE NS $a; RETURN 1",
    "USE NS a NS b; RETURN 1",
    "USE a; RETURN 1",
    "USE NS 1a; RETURN 1",
    "USE NS `a\\nb`; RETURN 1",
  ])("%j cannot be read, and is not sent to be read by the server", (text) => {
    expect(() => place(text)).toThrow("The USE in front of this text cannot be read.");
  });

  test("a name no header carries is refused", () => {
    expect(() => place("USE NS `\u00fc`; RETURN 1")).toThrow("only printable ASCII can. Nothing was sent.");
  });
});

test("a sign-in that is held to a place reads no other", () => {
  const heldTo = { namespace: "shop", database: "live" };
  expect(() => place("USE NS shop DB test; RETURN 1", { heldTo, token: true })).toThrow(
    "This token reads the database live of shop alone. Nothing was sent.",
  );
  expect(() => place("USE NS other DB live; RETURN 1", { heldTo: { namespace: "shop" } })).toThrow(
    "This user reads the namespace shop alone. Nothing was sent.",
  );
  expect(place("USE NS shop DB live; RETURN 1", { heldTo }).scope).toEqual(heldTo);
  expect(place("USE DB test; RETURN 1", { heldTo: { namespace: "shop" } }).scope.database).toBe("test");
});
