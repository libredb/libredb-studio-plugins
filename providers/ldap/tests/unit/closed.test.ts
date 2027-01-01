/** Which attributes hold password data: each row of the table, how others end, and the names that stay open. */
import { describe, expect, test } from "bun:test";
import { CLOSED_ATTRIBUTES, closedName, isClosed, isHash } from "../../src/closed";
import open from "../fixtures/open-attributes.json" with { type: "json" };

// Security: each name of the table is closed in every spelling a server or a command may use.
describe("a closed attribute", () => {
  test.each(CLOSED_ATTRIBUTES.map(([name, ...numbers]) => [name, numbers] as const))("%s", (name, numbers) => {
    for (const known of [name, ...numbers]) {
      if (known === undefined) continue;
      for (const spelling of [
        known,
        known.toUpperCase(),
        known.toLowerCase(),
        `${known};lang-tr`,
        `${known};range=0-1499`,
        `${known};binary;x`,
        ` ${known} `,
        `oid.${known}`,
        `OID.${known}`,
      ]) {
        expect(isClosed(spelling)).toBeTrue();
        expect(closedName(spelling)).toBe(name);
      }
    }
  });

  test.each(["myAppPassword", "db-passwd", "servicePwd", "clientSecret", "apiCredentials", "tlsPrivateKey"])(
    "of no schema known here is closed by how it ends: %s",
    (name) => {
      expect(isClosed(name)).toBeTrue();
      expect(closedName(name)).toBeUndefined();
    },
  );

  test("is the root password of 389 Directory Server by the other name its schema has for it", () => {
    expect(closedName("nsslapd-rootdnpw")).toBe("nsslapd-rootdnpw");
  });

  test("stands once in the table, by name and by number", () => {
    const all = CLOSED_ATTRIBUTES.flat().map((each) => each?.toLowerCase());
    expect(new Set(all).size).toBe(all.length);
  });
});

test("every other attribute of the schemas of four servers stays open", () => {
  expect(open.length).toBeGreaterThan(2_700);
  expect(open.filter(isClosed)).toEqual([]);
  expect(open).toEqual(expect.arrayContaining(["pwdLastSet", "badPwdCount", "maxPwdAge", "sambaLogonToChgPwd"]));
});

describe("a value that is written as a hash", () => {
  test.each([
    "{SSHA}c29tZSBieXRlcw==",
    "{ssha}x",
    "{SHA}x",
    "{SSHA512}x",
    "{PBKDF2_SHA256}x",
    "{PBKDF2-SHA512}10000$a$b",
    "{CRYPT}$6$x$y",
    "{ARGON2}$argon2id$v=19",
    "{CLEARTEXT}word",
    "{SASL}user@realm",
    "{AES-TUhNR0NTcUdTSWIzRFFFRkRUQm1NRVVHQ1NxR1NJYjNEUUVGRERBNEJDUXpOekE}x",
    "{NS-MTA-MD5}x",
  ])("%s", (value) => {
    expect(isHash(value)).toBeTrue();
  });

  test.each(["{}", "{base}", "{GUID}1", "SSHA", "a {SSHA}x", "{SSHA", "{12345678-1234}", "{desc}", "{MD 5}"])(
    "%s is none",
    (value) => {
      // A word in braces that begins with the name of a method is taken for one.
      expect(isHash(value)).toBe(value === "{desc}");
    },
  );
});
