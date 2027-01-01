/** The commands Studio writes: read back, each names the object it was written for. */
import { expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { ACTIVEMQ_FUNCTIONS } from "../../src/functions";
import { PRODUCTS } from "../../src/product";
import { randomNames } from "../helpers/random";

const { queueCommand, consumersCommand } = ACTIVEMQ_FUNCTIONS.artemis;

test("both products have the same two", () => {
  expect(ACTIVEMQ_FUNCTIONS.activemq).toEqual(ACTIVEMQ_FUNCTIONS.artemis);
});

test.each([
  ["orders", "orders"],
  ["a.b/c$d@e+f-g:h", "a.b/c$d@e+f-g:h"],
  ["a b", '"a b"'],
  ["#x", '"#x"'],
  ["-x", '"-x"'],
  ["\u0130zmir", '"\u0130zmir"'],
  ['q"x', '"q\\"x"'],
  ["a\nb", '"a\\nb"'],
])("%j is written as %s", (name, written) => {
  expect(queueCommand([name])).toBe(`browse ${written} limit 50`);
  expect(consumersCommand([name])).toBe(`consumers ${written}`);
});

test("whatever a queue is called, its command is read as the same name", () => {
  for (const name of ["limit", "where", ...randomNames(10_000, 3)]) {
    for (const product of Object.values(PRODUCTS)) {
      expect(readCommand(queueCommand([name]), product)).toEqual({
        name: "browse",
        queue: name,
        limit: 50,
        filter: undefined,
      });
      expect(readCommand(consumersCommand([name]), product)).toEqual({ name: "consumers", queue: name });
    }
  }
});
