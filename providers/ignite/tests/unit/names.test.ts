/** Names as a statement holds them, and the types their Java classes stand for. */
import { expect, test } from "bun:test";
import { classHash, classWord, isName, nameValue, quotedName, sqlWord } from "../../src/names";

test("a name is written with its quotes doubled, and one that no statement can hold is refused", () => {
  expect([quotedName(`a"b'c`), nameValue(`a"b'c`)]).toEqual([`"a""b'c"`, `'a"b''c'`]);
  for (const name of ["", "a\nb", "a\0", "x".repeat(1_001)]) {
    expect(isName(name)).toBe(false);
    expect(() => quotedName(name)).toThrow("A name has 1 to 1,000 characters and no control character.");
    expect(() => nameValue(name)).toThrow("Nothing was sent.");
  }
  expect([isName(1), isName("ü"), isName("x".repeat(1_000))]).toEqual([false, true, true]);
});

test("a class is known by the number Java has for its name", () => {
  expect(classHash("java.lang.String")).toBe(1_195_259_493);
  expect(classHash("java.lang.Integer")).toBe(-2_056_817_302);
  expect([classWord(1_195_259_493), classWord(7)]).toEqual(["java.lang.String", "<Java class 7>"]);
  expect(["java.lang.Long", "[B", "int", "org.example.Person"].map(sqlWord)).toEqual([
    "BIGINT",
    "VARBINARY",
    "INT",
    "OTHER",
  ]);
});
