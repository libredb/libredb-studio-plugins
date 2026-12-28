/**
 * Every name a key travels under in ChirpStack v4.20.2's messages, in the spelling of the protos and in that of the
 * JSON bodies, is dropped with its value wherever it stands.
 */
import { describe, expect, test } from "bun:test";
import { ChirpstackFailure } from "../../src/errors";
import { withoutKeys, withVariableNames } from "../../src/secrets";

const PLANTED = "PLANTED-KEY-VALUE";

/** The proto and the JSON spelling of every such member in ChirpStack's api, integration, internal and gw protos. */
const NAMES = [
  ...["app_key", "nwk_key", "gen_app_key", "app_s_key", "nwk_s_key", "nwk_s_enc_key", "s_nwk_s_int_key"],
  ...["f_nwk_s_int_key", "mc_app_s_key", "mc_nwk_s_key", "mc_key", "mc_key_encrypted", "root_wor_s_key", "wor_s_key"],
  ...["wor_s_int_key", "wor_s_enc_key", "aes_key", "kek", "kek_label", "session_key_id", "join_server_context"],
  ...["authorization", "Authorization", "token", "api_token", "password", "secret", "api_key"],
];
const camel = (name: string) => name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

describe("key material", () => {
  test.each(NAMES.flatMap((name) => [...new Set([name, camel(name)])]))("%s is dropped at every depth", (name) => {
    const body = { [name]: PLANTED, kept: 1, list: [{ deep: { [name]: { aesKey: PLANTED, kept: PLANTED } } }] };
    const read = withoutKeys(body);
    expect(JSON.stringify(read.value)).toBe('{"kept":1,"list":[{"deep":{}}]}');
    expect(read.dropped).toEqual([name]);
  });

  test("what names no key stays as it was, bytes and nulls included", () => {
    const bytes = Buffer.from([1, 2]);
    const body = {
      devAddr: "01020304",
      frm_payload: ["DevStatusReq", { RekeyInd: { minor: 1 } }],
      data: bytes,
      none: null,
      zero: 0,
      keyboard: "x",
      measurement_keys: ["battery"],
    };
    const read = withoutKeys(body);
    expect(read.value).toEqual(body);
    expect((read.value as { data: Buffer }).data).toBe(bytes);
    expect(read.dropped).toEqual([]);
  });

  test.each([
    ...[
      "key",
      "last_key",
      "pressedKey",
      "door-key",
      "publicKey",
      "water_token",
      "APP_KEY",
      "mc-key-encrypted",
      "voiceSKey",
    ],
    // Spelt as one word, a name is known only by the list.
    ...["appskey", "NWKSKEY", "rootworskey", "joinservercontext", "apikey", "accesstoken"],
  ])("%s names a key", (name) => {
    expect(withoutKeys({ [name]: PLANTED })).toEqual({ value: {}, dropped: [name] });
  });

  test.each([
    ...["hotkey", "turkey", "monkey", "whiskey", "donkey", "keyboard", "keys", "key_count", "tokens", "session_keys"],
    ...["battery", "monkeyCount", "tokenCount", "variables"],
  ])("%s names none", (name) => {
    expect(withoutKeys({ [name]: 1 })).toEqual({ value: { [name]: 1 }, dropped: [] });
  });

  test("a device record's variables keep their names and lose their values, whatever the names are", () => {
    const variables = { threshold: PLANTED, api_token: PLANTED };
    expect(withVariableNames({ device: { name: "freezer-1", variables }, created_at: null })).toEqual({
      device: { name: "freezer-1", variables: ["api_token", "threshold"] },
      created_at: null,
    });
    expect(withVariableNames({ device: null })).toEqual({ device: null });
  });

  test("a payload's own variables are data, and only a key among them is dropped", () => {
    const object = { variables: { temp: 21.5, api_token: PLANTED } };
    const listed = { variables: [{ name: "temp", value: 21.5 }] };
    expect(withoutKeys([object, listed])).toEqual({
      value: [{ variables: { temp: 21.5 } }, listed],
      dropped: ["api_token"],
    });
  });

  test("a value nested past 254 levels is refused in words of our own", () => {
    const nested = (levels: number): unknown => (levels === 0 ? 1 : [nested(levels - 1)]);
    expect(withoutKeys(nested(254)).dropped).toEqual([]);
    expect(() => withoutKeys(nested(255))).toThrow(ChirpstackFailure);
    expect(() => withoutKeys(nested(255))).toThrow("deeper than 254 levels");
  });

  test("each dropped name is told once, sorted", () => {
    expect(withoutKeys([{ nwkSKey: 1, appSKey: 1 }, { appSKey: 2 }]).dropped).toEqual(["appSKey", "nwkSKey"]);
  });

  test("a member named __proto__ stays a plain member", () => {
    const read = withoutKeys(JSON.parse('{"__proto__":{"appSKey":"x","kept":1}}'));
    expect(JSON.stringify(read.value)).toBe('{"__proto__":{"kept":1}}');
  });
});
