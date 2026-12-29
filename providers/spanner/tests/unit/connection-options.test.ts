/** The fields of a connection: what each may hold, and which way of connecting takes which. Nothing here has a socket. */
import { describe, expect, test } from "bun:test";
import { OPTION_SENTENCES as S, readConnectionOptions } from "../../src/connection-options";
import { CREDENTIAL_SENTENCES } from "../../src/google-credentials";
import { ACCESS_TOKEN, authorizedUser, serviceAccount } from "../helpers/credentials";
import { DATABASE, IDS, openContext, refusalOf } from "../helpers/served";
import { spannerProviderImpl } from "../../src/provider";
import { loopbackEgress } from "../helpers/egress";

const GOOGLE = { ...IDS, password: ACCESS_TOKEN };
const EMULATOR = { ...IDS, authMethod: "emulator", host: "localhost" };

test("each engine has its dialect, and the ids make the database's full name", () => {
  expect(readConnectionOptions("spanner", GOOGLE)).toEqual({
    dialect: "g",
    access: { kind: "google", credentials: { type: "access_token", token: ACCESS_TOKEN } },
    database: "shop",
    databaseName: DATABASE,
    role: undefined,
  });
  expect(readConnectionOptions("spannerpg", { ...EMULATOR, role: "Reader_1" })).toMatchObject({
    dialect: "p",
    access: { kind: "emulator", host: "localhost", port: 9010 },
    role: "Reader_1",
  });
  expect(() => readConnectionOptions("other", GOOGLE)).toThrow("serves no engine other");
});

test.each([
  ["an unknown way", { ...IDS, authMethod: "rest" }, S.unknownWay],
  ["an emulator with a token", { ...EMULATOR, password: ACCESS_TOKEN }, S.emulatorWithCredential],
  ["Google Cloud with a host", { ...GOOGLE, host: "localhost" }, S.googleWithAddress],
  ["Google Cloud with a port", { ...GOOGLE, authMethod: "google", port: 9010 }, S.googleWithAddress],
  ["Google Cloud without a credential", IDS, CREDENTIAL_SENTENCES.missing],
  ["a blank credential", { ...IDS, password: " \n" }, CREDENTIAL_SENTENCES.missing],
  ["an emulator without a host", { ...IDS, authMethod: "emulator" }, S.hostMissing],
  ["no project", { ...GOOGLE, project: "" }, S.projectMissing],
  ["no instance", { ...GOOGLE, instance: undefined }, S.instanceMissing],
  ["no database", { ...GOOGLE, database: "" }, S.databaseMissing],
  ["a role with a space", { ...GOOGLE, role: "a b" }, S.roleForm],
])("%s is refused in its own words", (_case, fields, sentence) => {
  expect(() => readConnectionOptions("spanner", fields as never)).toThrow(sentence);
});

const AWKWARD = ["a/b", "..", "a..b", "%2f", "a%2fb", "a b", "a\nb", "A", "é", "a?b", "a#b"];
test.each(["project", "instance", "database"])("no %s leaves the resource's name", (field) => {
  for (const value of AWKWARD) {
    for (const base of [GOOGLE, EMULATOR]) {
      expect(() => readConnectionOptions("spanner", { ...base, [field]: value })).toThrow("Nothing was sent.");
    }
  }
});

test("the lengths and the forms of the ids", () => {
  const takes = (field: string, value: string) => {
    try {
      readConnectionOptions("spanner", { ...GOOGLE, [field]: value });
      return true;
    } catch {
      return false;
    }
  };
  const long = (length: number) => "a".repeat(length);
  expect(["abcdef", long(30), "example.com:my-app"].map((id) => takes("project", id))).toEqual([true, true, true]);
  expect(["abcde", long(31), "abcdef-", "1abcdef"].map((id) => takes("project", id))).toEqual(Array(4).fill(false));
  expect(["ab", long(64)].map((id) => takes("instance", id))).toEqual([true, true]);
  expect(["a", long(65), "a-"].map((id) => takes("instance", id))).toEqual([false, false, false]);
  expect(["ab", "a_b-c", long(30)].map((id) => takes("database", id))).toEqual([true, true, true]);
  expect(["a", long(31), "a_"].map((id) => takes("database", id))).toEqual([false, false, false]);
  expect([long(128), "a_1"].map((id) => takes("role", id))).toEqual([true, true]);
  expect([long(129), "1a", "a-b"].map((id) => takes("role", id))).toEqual([false, false, false]);
});

describe("an emulator beside a credential", () => {
  test.each([
    ["a token", () => ACCESS_TOKEN],
    ["a service account's key", () => serviceAccount()],
    ["an authorized user's file", () => authorizedUser()],
  ])("%s: nothing is dialled, and no sentence holds it", async (_kind, credential) => {
    const egress = loopbackEgress();
    const password = credential();
    const told = await refusalOf(
      Promise.resolve(spannerProviderImpl().open(openContext({ egress, connection: { ...EMULATOR, password } }))),
    );
    expect(told).toEqual({ kind: "config", message: S.emulatorWithCredential });
    expect(egress.asked).toEqual([]);
  });
});
