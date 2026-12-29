/** What Test Connection says of a connection that works. */
import { expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import { readConnectionOptions } from "../../src/connection-options";
import { ACCESS_TOKEN, serviceAccount } from "../helpers/credentials";
import { IDS } from "../helpers/served";

const accessOf = (fields: object) => readConnectionOptions("spanner", { ...IDS, ...fields } as never).access;
const ids = (fields: object, readOnly = false) => cautionsOf(accessOf(fields), readOnly).map(({ id }) => id);

test("an emulator, a pasted token and a read-only connection each have their caution", () => {
  expect(ids({ authMethod: "emulator", host: "localhost" })).toEqual(["emulator"]);
  expect(ids({ password: ACCESS_TOKEN })).toEqual(["access-token"]);
  expect(ids({ password: serviceAccount() })).toEqual([]);
  expect(ids({ password: serviceAccount() }, true)).toEqual(["read-only-views"]);
  expect(ids({ password: ACCESS_TOKEN }, true)).toEqual(["access-token", "read-only-views"]);
});
