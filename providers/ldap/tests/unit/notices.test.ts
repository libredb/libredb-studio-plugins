import { describe, expect, test } from "bun:test";
import { alsoElsewhere, atMostSentence, cutSentence, elsewhereSentence, NOWHERE_ELSE } from "../../src/notices";
import { optionsOf, PASSWORD, SIGN_IN } from "../helpers/line";

const OPTIONS = optionsOf(389, { connection: SIGN_IN });
const told = (...written: readonly string[]): string =>
  elsewhereSentence(
    alsoElsewhere(
      NOWHERE_ELSE,
      written.map((each) => [each]),
      OPTIONS,
    ),
  );

describe("the parts at other addresses", () => {
  // Security: an address may carry a user with a password, and a query of its own.
  test.each([
    ["ldap://user:word@host.example.test:1389/dc=x?sn?sub?(userPassword=*)", "ldap://host.example.test:1389/dc=x"],
    ["LDAPS://host/ou=a%20b,dc=x", "ldaps://host/ou=a b,dc=x"],
    ["ldap://a@b:c@host/", "ldap://host"],
    ["ldap:///dc=x", "ldap:///dc=x"],
    ["ldap://host/dc=%zz", "ldap://host/dc=%zz"],
    [`ldap://host/cn=${PASSWORD}`, "ldap://host/cn=[redacted]"],
  ])("%s is %s", (written, plain) => {
    const sentence = told(written);
    expect(sentence).not.toContain("word");
    expect(sentence).not.toContain(PASSWORD);
    if (!plain.includes("redacted"))
      expect(sentence).toBe(`1 part of this answer is at another address: ${plain}. It was not read.`);
  });

  test("are counted, and three of them named", () => {
    const hosts = (count: number) => Array.from({ length: count }, (_, at) => `ldap://h${at}/`);
    expect(told(...hosts(3))).toBe(
      "3 parts of this answer are at other addresses: ldap://h0, ldap://h1, ldap://h2. They were not read.",
    );
    expect(told(...hosts(5))).toBe(
      "5 parts of this answer are at other addresses: ldap://h0, ldap://h1, ldap://h2 and others. They were not read.",
    );
    expect(told("ldap://a/", "ldap://a/")).toBe(
      "2 parts of this answer are at other addresses: ldap://a. They were not read.",
    );
    expect(told("http://a/")).toBe("1 part of this answer is at another address. It was not read.");
  });
});

test("the end of an answer is told by its code, and another code with the server's text", () => {
  const cut = (code: number) => cutSentence({ result: { code, matched: "", text: "why", referrals: [] } }, OPTIONS);
  expect(cut(3)).toBe("The server stopped at a time limit. Entries may be missing.");
  expect(cut(4)).toContain("(size limit). There are more entries.");
  expect(cut(11)).toContain("a limit of its administrator.");
  expect(cut(80)).toBe("The server ended the answer with code 80. Entries may be missing. The server says: why");
  expect([atMostSentence(1_000, "has"), atMostSentence(1, "may")]).toEqual([
    "The answer ends at -z 1,000; the server has more.",
    "The answer ends at -z 1; the server may have more.",
  ]);
});
