/** The commands Studio is handed for a row: each is read by the editor to the very entry it was written for. */
import { describe, expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { escapeValue, parseDn, writeDn } from "../../src/dn";
import { equals } from "../../src/filter";
import { LDAP_FUNCTIONS } from "../../src/functions";
import { BASE } from "../helpers/ldap-server";
import { ODD_VALUES } from "../helpers/names";

const { ldapEntryRequest, ldapRowAction } = LDAP_FUNCTIONS.ldap;
const KEYS = ODD_VALUES.map((value) => [value, `${BASE}/ou=a/cn=${escapeValue(Buffer.from(value))}`] as const);

describe("an entry", () => {
  test.each(KEYS)("called %j", (value, key) => {
    const name = [[{ type: "cn", value: Buffer.from(value) }], ...parseDn(`ou=a,${BASE}`)];
    for (const [text, scope, attributes] of [
      [ldapEntryRequest([key]), "base", []],
      [ldapRowAction([key], "read"), "base", []],
      [ldapRowAction([key], "children"), "one", []],
      [ldapRowAction([key], "operational"), "base", ["*", "+"]],
    ] as const) {
      const command = readCommand(text);
      expect(parseDn(command.base ?? "")).toEqual(name);
      expect(command).toMatchObject({ base: writeDn(name), scope, attributes: [...attributes] });
    }
  });
});

test("a class has the command for its entries", () => {
  for (const text of [ldapEntryRequest(["person"]), ldapRowAction(["person"], "entries")]) {
    expect(text).toBe("ldapsearch '(objectClass=person)'");
  }
  for (const name of ["a)(b", "a*", "back\\slash", "it's"]) {
    expect(readCommand(ldapEntryRequest([name])).filter.bytes).toEqual(equals("objectClass", name));
  }
});

test("another action is an error of the caller", () => {
  for (const action of ["drop", "constructor"]) expect(() => ldapRowAction([BASE], action)).toThrow("no such action");
});
