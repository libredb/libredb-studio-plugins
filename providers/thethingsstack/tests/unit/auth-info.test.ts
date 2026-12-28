/** What `/auth_info` says of an API key: whose it is and what it may do. The answers' shapes are the server's own. */
import { describe, expect, test } from "bun:test";
import { readAuthInfo } from "../../src/auth-info";

const answer = (entity: unknown, rights: unknown = ["RIGHT_APPLICATION_INFO"], rest: object = {}) => ({
  api_key: { api_key: { id: "ID", name: "studio", rights }, entity_ids: entity },
  ...rest,
});

describe("readAuthInfo", () => {
  test("names each kind of entity a key can belong to", () => {
    const entity = (ids: unknown) => readAuthInfo(answer(ids))?.entity;
    expect(entity({ application_ids: { application_id: "app1" } })).toEqual({ kind: "application", id: "app1" });
    expect(entity({ gateway_ids: { gateway_id: "gw1" } })).toEqual({ kind: "gateway", id: "gw1" });
    expect(entity({ organization_ids: { organization_id: "acme" } })).toEqual({ kind: "organization", id: "acme" });
    expect(entity({ user_ids: { user_id: "admin" } })).toEqual({ kind: "user", id: "admin" });
  });

  test("keeps the rights that have a right's form and the administrator's mark", () => {
    const user = { user_ids: { user_id: "admin" } };
    expect(readAuthInfo(answer(user, ["RIGHT_USER_INFO", "NNSXS.X.Y", 7, "RIGHT_ALL"], { is_admin: true }))).toEqual({
      entity: { kind: "user", id: "admin" },
      rights: new Set(["RIGHT_USER_INFO", "RIGHT_ALL"]),
      isAdmin: true,
    });
    expect(readAuthInfo(answer(user, undefined))?.isAdmin).toBe(false);
  });

  test.each([
    ["the empty answer to a request without a key", {}],
    ["an entity of no known kind", answer({ client_ids: { client_id: "x" } })],
    ["an entity without an id", answer({ application_ids: {} })],
    ["an application whose id is no id", answer({ application_ids: { application_id: "../x" } })],
    ["another kind of sign-in", { oauth_access_token: { user_ids: { user_id: "admin" } } }],
    ["a value that is no object", null],
  ])("answers nothing for %s", (_what, body) => {
    expect(readAuthInfo(body)).toBeUndefined();
  });
});
