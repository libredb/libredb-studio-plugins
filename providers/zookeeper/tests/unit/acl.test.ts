/** An access list as text: what it is read as, and what is refused before the server sees it. */
import { describe, expect, test } from "bun:test";
import { lettersOf, readAccessList } from "../../src/acl";

const HASH = `${"A".repeat(27)}=`;
const FORM = "An access list is scheme:id:permissions, joined by commas, for example auth::cdrwa.";

test("entries are read with their rights, in any order of the letters", () => {
  expect(readAccessList(`world:anyone:r,auth::cdrwa,digest:ann:${HASH}:wr,ip:10.0.0.0/8:a,sasl:bob:cd`)).toEqual([
    { permissions: 1, scheme: "world", id: "anyone" },
    { permissions: 31, scheme: "auth", id: "" },
    { permissions: 3, scheme: "digest", id: `ann:${HASH}` },
    { permissions: 16, scheme: "ip", id: "10.0.0.0/8" },
    { permissions: 12, scheme: "sasl", id: "bob" },
  ]);
});

test("an id may hold commas and colons, as a certificate's name and an address do", () => {
  expect(readAccessList("x509:CN=studio,O=Example Org,C=TR:cdrwa,ip:fe80::a:r,ip:::1:w")).toEqual([
    { permissions: 31, scheme: "x509", id: "CN=studio,O=Example Org,C=TR" },
    { permissions: 1, scheme: "ip", id: "fe80::a" },
    { permissions: 2, scheme: "ip", id: "::1" },
  ]);
});

describe("a list is refused", () => {
  test.each([
    ["", FORM],
    ["world:anyone", FORM],
    ["world:anyone:", FORM],
    ["world:anyone:rx", FORM],
    ["world:anyone:r,", FORM],
    ["world:anyone:r,,", FORM],
    [":anyone:r", FORM],
    ["sasl:a\u0000b:r", FORM],
    ["world:anyone:rr", "An entry of an access list holds each letter once."],
    ["world:all:r", "world takes the id anyone and no other."],
    ["auth:ann:r", "auth takes no id, since it means your own sign-in: auth::cdrwa."],
    ["ip::r", "ip needs an address, for example ip:10.0.0.0/8:r."],
    ["sasl::r", "sasl needs a user."],
    ["x509::r", "x509 needs the name of a certificate."],
    ["super::cdrwa", "An access list takes the schemes world, auth, digest, ip, sasl and x509."],
    ["toString:a:r", "An access list takes the schemes world, auth, digest, ip, sasl and x509."],
    ["host:a:r", "An access list takes the schemes world, auth, digest, ip, sasl and x509."],
  ])("%j", (text, sentence) => {
    expect(readAccessList(text)).toBe(sentence);
  });

  test("where a digest entry has not its whole hash", () => {
    const sentence =
      "A digest entry needs user:hash with the hash of 28 characters. To give yourself access, write auth::cdrwa.";
    for (const id of [
      "ann",
      "ann:x",
      "ann:",
      `:${HASH}`,
      `ann:${HASH.slice(1)}`,
      `ann:A${HASH}`,
      `ann:${"A".repeat(28)}`,
    ]) {
      expect(readAccessList(`digest:${id}:r`)).toBe(sentence);
    }
  });

  test("above 1,000 entries", () => {
    const list = (count: number) => Array(count).fill("world:anyone:r").join(",");
    expect(readAccessList(list(1_000))).toHaveLength(1_000);
    expect(readAccessList(list(1_001))).toBe("An access list takes at most 1,000 entries.");
  });
});

test("the letters of the rights are written as zkCli.sh writes them", () => {
  expect([0, 1, 31, 30, 6].map(lettersOf)).toEqual(["", "r", "cdrwa", "cdwa", "cw"]);
});

test("a megabyte of one character is read in well under a second", () => {
  for (const part of [":", "a", "c", ",", ":c", "a:", "sasl:a:", "sasl:c:c"]) {
    const started = performance.now();
    readAccessList(`sasl:${part.repeat(1_048_576 / part.length)}`);
    expect(performance.now() - started).toBeLessThan(500);
  }
});
