/** What Test Connection adds to a connection that works. */
import { expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import { SIGN_IN } from "../helpers/credentials";

test("the password everyone knows, and a version nobody tested", () => {
  const idsOf = (...args: Parameters<typeof cautionsOf>) => cautionsOf(...args).map(({ id }) => id);
  expect(idsOf({ user: "root", password: "root" }, "2.0.12")).toEqual(["default-password"]);
  expect(idsOf({ user: "other", password: "root" }, "2.0.12")).toEqual([]);
  expect(idsOf(SIGN_IN, "1.3.2")).toEqual([]);
  for (const version of ["1.2.0", "2.1.0", "3.0.0", undefined]) {
    expect(idsOf(SIGN_IN, version)).toEqual(["version-not-tested"]);
  }
  expect(cautionsOf(SIGN_IN, undefined)[0]!.text).toStartWith("This server is IoTDB of a version it does not name.");
});
