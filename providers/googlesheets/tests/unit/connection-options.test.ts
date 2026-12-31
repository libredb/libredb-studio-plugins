/** The two fields of a connection as the client takes them, and that no refusal repeats either of them. */
import { expect, test } from "bun:test";
import { ADDRESS_SENTENCE } from "../../src/spreadsheet-address";
import { readConnectionOptions } from "../../src/connection-options";
import { CLIENT_EMAIL, fields, KEY_ID, SPREADSHEET_ID } from "../helpers/credentials";
import { failure } from "../helpers/failure";

test("a connection is the id in its address and the key in its paste", () => {
  const { spreadsheetId, key } = readConnectionOptions(fields());
  expect(spreadsheetId).toBe(SPREADSHEET_ID);
  expect([key.clientEmail, key.keyId, key.key.type]).toEqual([CLIENT_EMAIL, KEY_ID, "private"]);
});

test("nothing else of a connection is read", () => {
  const more = { host: "127.0.0.1", port: 1, user: "someone", tokenOrigin: "http://127.0.0.1" };
  expect(Object.keys(readConnectionOptions({ ...fields(), ...more })).sort()).toEqual(["key", "spreadsheetId"]);
});

test.each([[undefined], [""], [42]])("a field that is %p is refused as an empty one", async (value) => {
  const address = await failure(() => readConnectionOptions({ ...fields(), database: value }));
  expect([address.kind, address.message]).toEqual(["config", ADDRESS_SENTENCE]);
  const key = await failure(() => readConnectionOptions({ ...fields(), password: value }));
  expect(key.kind).toBe("config");
  expect(key.message).toStartWith("Service account key is empty.");
});

test("a refusal of one field repeats neither of them", async () => {
  const MARK = "marked-4711";
  for (const wrong of [{ database: `https://example.org/${MARK}` }, { password: `{"type": "${MARK}"}` }]) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after the other.
    const { kind, message } = await failure(() => readConnectionOptions({ ...fields(), ...wrong }));
    expect(kind).toBe("config");
    expect(message).toEndWith("Nothing was sent.");
    for (const field of [MARK, SPREADSHEET_ID, CLIENT_EMAIL, KEY_ID]) expect(message).not.toContain(field);
  }
});
