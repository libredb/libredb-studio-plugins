/** The bytes of each request, word for word, and that the table of them holds nothing that changes a directory. */
import { describe, expect, test } from "bun:test";
import { present } from "../../src/filter";
import { LDAP_REQUESTS, message, type Search, searchControls } from "../../src/requests";

const hex = (body: Buffer, controls: readonly Buffer[] = []): string => message(1, body, controls).toString("hex");

const SEARCH: Search = { base: "dc=x", scope: "one", filter: present("objectClass"), attributes: ["cn", "sn"] };

test("the table holds six requests, and no tag of one that changes a directory", () => {
  expect(Object.keys(LDAP_REQUESTS)).toEqual(["bind", "bindExternal", "startTls", "whoAmI", "search", "unbind"]);
  expect(Object.isFrozen(LDAP_REQUESTS)).toBeTrue();
  const tags = [
    LDAP_REQUESTS.bind("u", "p"),
    LDAP_REQUESTS.bindExternal(),
    LDAP_REQUESTS.startTls(),
    LDAP_REQUESTS.whoAmI(),
    LDAP_REQUESTS.search(SEARCH),
    LDAP_REQUESTS.unbind(),
  ].map((body) => body[0]);
  // Modify, add, delete, rename, compare and abandon are 0x66, 0x68, 0x4a, 0x6c, 0x6e and 0x50.
  expect(new Set(tags)).toEqual(new Set([0x60, 0x77, 0x63, 0x42]));
});

test.each([
  ["bind", LDAP_REQUESTS.bind("dc=x", "pw"), "3012020101600d020103040464633d7880027077"],
  ["bindExternal", LDAP_REQUESTS.bindExternal(), "301802010160130201030400a30c040845585445524e414c0400"],
  ["startTls", LDAP_REQUESTS.startTls(), "301d02010177188016312e332e362e312e342e312e313436362e3230303337"],
  ["whoAmI", LDAP_REQUESTS.whoAmI(), "301e02010177198017312e332e362e312e342e312e343230332e312e31312e33"],
  ["unbind", LDAP_REQUESTS.unbind(), "30050201014200"],
])("%s", (_, body, bytes) => {
  expect(hex(body)).toBe(bytes);
});

describe("a search", () => {
  test("names its base, its scope, its limits, its filter and its attributes", () => {
    // 60 seconds, no number of entries, no alias followed, and values as well as names.
    expect(hex(LDAP_REQUESTS.search(SEARCH))).toBe(
      "3031020101632c040464633d780a01010a010002010002013c010100870b6f626a656374436c61737330080402636e0402736e",
    );
  });

  test("asks for a page and for referrals as entries in controls that are not critical", () => {
    const controls = searchControls({ ...SEARCH, showsReferrals: true }, { size: 500, cookie: Buffer.from("ab") });
    const name = (text: string): string => Buffer.from(text).toString("hex");
    expect(controls.map((control) => control.toString("hex"))).toEqual([
      `30240416${name("1.2.840.113556.1.4.319")}040a3008020201f404026162`,
      `30190417${name("2.16.840.1.113730.3.4.2")}`,
    ]);
    expect(searchControls(SEARCH, undefined)).toEqual([]);
  });
});
