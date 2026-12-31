/** What Test Connection says of a connection that works. */
import { expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import { SIGN_IN } from "../helpers/credentials";

const FACTS = { version: "2.18.0", active: true, signInOff: false };
const idsOf = (...args: Parameters<typeof cautionsOf>): (string | undefined)[] =>
  cautionsOf(...args).map(({ id }) => id);

test("a tested version and a sign-in the server checked need no word", () => {
  for (const version of ["2.16.0", "2.17.0", "2.18.0", "2.18.1", "8.9.0", "8.9.41"]) {
    expect([idsOf(undefined, { ...FACTS, version }), idsOf(SIGN_IN, { ...FACTS, version })]).toEqual([[], []]);
  }
});

test("another version is named, and one that states none is told as such", () => {
  for (const [product, version] of [
    ["Apache Ignite", "2.15.0"],
    ["Apache Ignite", "2.19.0"],
    ["GridGain", "8.8.34"],
  ] as const) {
    expect(cautionsOf(undefined, { ...FACTS, version })[0]!.text).toBe(
      `This server is ${product} ${version}. The provider has been tested with Apache Ignite 2.16.0 and 2.18.0 and GridGain 8.9.41.`,
    );
  }
  expect(cautionsOf(undefined, { ...FACTS, version: undefined })[0]!.text).toContain("of a version it does not name");
});

test("a password nobody checked, and one everyone knows, are told", () => {
  const delivered = { user: "ignite", password: "ignite" };
  expect(idsOf(SIGN_IN, { ...FACTS, signInOff: true })).toEqual(["sign-in-off"]);
  expect(idsOf(delivered, FACTS)).toEqual(["default-password"]);
  expect(idsOf(undefined, { ...FACTS, signInOff: true })).toEqual([]);
});

test("a cluster that is not active says so, and nothing of a version it could not be asked for", () => {
  expect(idsOf(undefined, { version: undefined, active: false, signInOff: false })).toEqual(["cluster-inactive"]);
});
