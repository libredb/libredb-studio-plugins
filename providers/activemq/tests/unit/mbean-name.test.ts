/** A name as a part of an MBean's name: always the same name to the broker, never a pattern and never a second part. */
import { describe, expect, test } from "bun:test";
import { artemisName, classicName } from "../../src/mbean-name";
import { readMBean } from "../helpers/request-reader";
import { randomNames } from "../helpers/random";

const partOf = (spelling: string) => {
  const { parts, open } = readMBean(`d:type=Broker,name=${spelling}`);
  expect([...parts.keys()]).toEqual(["type", "name"]);
  expect(open).toBeFalse();
  return parts.get("name");
};

test.each([
  ["orders", '"orders"'],
  ["a b", '"a b"'],
  ["a=b,c:d", '"a=b,c:d"'],
  ["a*b?", '"a\\*b\\?"'],
  ['q"x', '"q\\"x"'],
  ["back\\slash", '"back\\\\slash"'],
  ["a\nb", '"a\\nb"'],
  ["\u0130zmir", '"\u0130zmir"'],
])("Artemis has %j under %s", (name, spelling) => {
  expect(artemisName(name)).toBe(spelling);
});

test.each([
  ["orders", "orders"],
  ["a b", "a b"],
  ["a=b", "a&amp;b"],
  ["a*b?", "a&ast;b&qmark;"],
  ["a:b,c", "a_b_c"],
  [`'q"`, "_q_"],
  ["a&amp;b", "a&amp;b"],
  ["a/b.c::d", "a/b.c__d"],
])("ActiveMQ Classic has %j under %s", (name, spelling) => {
  expect(classicName(name)).toBe(spelling);
});

test("two names of ActiveMQ Classic may have one spelling", () => {
  expect(classicName("a:b")).toBe(classicName("a_b"));
});

test("whatever a name holds, it is one part, no pattern, and the same name to Artemis", () => {
  for (const name of randomNames(10_000)) {
    expect(partOf(artemisName(name))).toEqual({ value: name, pattern: false, quoted: true });
    if (!/[\n\r]/.test(name)) expect(partOf(classicName(name))).toMatchObject({ pattern: false, quoted: false });
  }
});

describe("a name no broker has", () => {
  test.each([
    ["", "A name must not be empty."],
    ["x".repeat(4_097), "A name takes at most 4,096 characters."],
    ["a\0b", "A name takes no NUL and no half of a character."],
    ["a\ud83d", "A name takes no NUL and no half of a character."],
  ])("is refused before anything is sent: %#", (name, sentence) => {
    for (const spell of [artemisName, classicName]) expect(() => spell(name)).toThrow(`${sentence} Nothing was sent.`);
  });

  test("ActiveMQ Classic has none with a line break", () => {
    for (const name of ["a\nb", "a\rb"]) expect(() => classicName(name)).toThrow("no name with a line break in it");
  });
});
