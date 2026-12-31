/** The fields of a connection: what the client gets of them, and that no refusal repeats a credential. */
import { describe, expect, test } from "bun:test";
import { readConnectionOptions } from "../../src/connection-options";
import { CONSUMER_KEY, CONSUMER_SECRET, FIELDS, HOST } from "../helpers/credentials";

test("the fields become one address, whose certificate is always checked, and one credential", () => {
  const options = readConnectionOptions({ ...FIELDS, host: "https://Example.lightning.force.com/lightning/page/home" });
  expect(options).toMatchObject({
    origin: { scheme: "https", host: HOST, port: 443 },
    tls: { rejectUnauthorized: true, identity: HOST },
    consumerKey: CONSUMER_KEY,
    consumerSecret: CONSUMER_SECRET,
  });
  const pair = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString("base64").replaceAll("=", "");
  for (const form of [CONSUMER_KEY, CONSUMER_SECRET, pair]) expect(options.secretForms).toContain(form);
});

describe("a field that cannot be sent", () => {
  test.each([
    ["user", "", "Enter Consumer Key"],
    ["user", "a b", "Consumer Key must be"],
    ["user", "a:b", "Consumer Key must be"],
    ["user", "ké", "Consumer Key must be"],
    ["user", "k".repeat(513), "Consumer Key must be"],
    ["password", "", "Enter Consumer Secret"],
    ["password", "a b", "Consumer Secret must be"],
    ["password", "a\n", "Consumer Secret must be"],
    ["password", "s".repeat(513), "Consumer Secret must be"],
    ["host", "login.salesforce.com", "Enter the My Domain of your org"],
  ])("%s %j is refused, and not repeated", (field, value, sentence) => {
    const read = () => readConnectionOptions({ ...FIELDS, [field]: value });
    expect(read).toThrow(sentence);
    expect(read).toThrow("Nothing was sent.");
    if (value.trim().length > 3 && field !== "host") expect(read).not.toThrow(value);
  });

  test("a secret holds a colon and every other visible character, and a key every other one", () => {
    const visible = Array.from({ length: 94 }, (_, at) => String.fromCharCode(0x21 + at)).join("");
    const key = visible.replace(":", "");
    expect(readConnectionOptions({ ...FIELDS, user: key, password: visible })).toMatchObject({
      consumerKey: key,
      consumerSecret: visible,
    });
  });
});
