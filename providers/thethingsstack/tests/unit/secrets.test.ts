/**
 * The drop of key material by member name. The names are written here again, from the API definitions of The Things
 * Stack 3.37.0, rather than read from the module, so a name taken out of the module fails this test.
 */
import { describe, expect, test } from "bun:test";
import { AnswerTooDeepError, dropSecrets, MAX_JSON_DEPTH } from "../../src/secrets";
import { SECRET_MEMBER_NAMES } from "../helpers/secret-names";

const camel = (name: string) => name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

describe("dropSecrets", () => {
  test.each(SECRET_MEMBER_NAMES.map((name) => [name]))("drops %s in snake case, camel case and capitals", (name) => {
    for (const spelling of [name, camel(name), name.toUpperCase()]) {
      expect(dropSecrets({ kept: 1, [spelling]: { key: "SECRET" } })).toEqual({ kept: 1 });
    }
  });

  test("drops at any depth, inside lists too, and keeps the rest as it was", () => {
    const answer = {
      ids: { device_id: "otaa-1" },
      session: { dev_addr: "01000002", keys: { app_s_key: { key: "SECRET" } }, last_f_cnt_up: 3 },
      list: [{ uplink_token: "SECRET", snr: 9.5 }, null, "text", [{ secret: "SECRET", a: true }]],
    };
    expect(dropSecrets(answer)).toEqual({
      ids: { device_id: "otaa-1" },
      session: { dev_addr: "01000002", last_f_cnt_up: 3 },
      list: [{ snr: 9.5 }, null, "text", [{ a: true }]],
    });
    expect(JSON.stringify(dropSecrets(answer))).not.toContain("SECRET");
  });

  test("keeps the members that only look alike", () => {
    const kept = { network_server_address: "a", join_eui: "b", supports_join: true, up_formatter_parameter: "key" };
    expect(dropSecrets(kept)).toEqual(kept);
  });

  test("a member named __proto__ stays data and changes no prototype", () => {
    const dropped = dropSecrets(JSON.parse('{"__proto__":{"polluted":1},"a":1}')) as Record<string, unknown>;
    expect(Object.getPrototypeOf(dropped)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("an answer nested past the bound is refused, not cut", () => {
    const nested = (depth: number): unknown => (depth === 0 ? 1 : { a: nested(depth - 1) });
    expect(dropSecrets(nested(MAX_JSON_DEPTH))).toEqual(nested(MAX_JSON_DEPTH));
    expect(() => dropSecrets(nested(MAX_JSON_DEPTH + 1))).toThrow(AnswerTooDeepError);
  });
});
