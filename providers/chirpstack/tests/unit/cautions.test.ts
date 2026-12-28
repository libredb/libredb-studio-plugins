import { describe, expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import { ADMIN_KEY, LOGIN_TOKEN, TENANT_KEY } from "../helpers/connection";

describe("the cautions of a key", () => {
  test("an admin key and a login token have one each, a tenant's key none", () => {
    expect(cautionsOf(TENANT_KEY, false)).toEqual([]);
    expect(cautionsOf(ADMIN_KEY, true)).toEqual([{ id: "admin-key" }]);
    expect(cautionsOf(LOGIN_TOKEN, false)).toEqual([{ id: "session-token" }]);
  });

  test("a login token lists tenants whoever it is, so it is no admin key for that", () => {
    expect(cautionsOf(LOGIN_TOKEN, true)).toEqual([{ id: "session-token" }]);
  });

  test("a text that is no token says nothing of itself", () => {
    for (const key of ["plain", "a.b.c", "a.bnVsbA.c", "a.NQ.c", ""]) expect(cautionsOf(key, false)).toEqual([]);
  });
});
