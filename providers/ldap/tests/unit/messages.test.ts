import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import { readMessage } from "../../src/messages";
import { entryAnswer, int, referenceAnswer, resultAnswer, tlv } from "../helpers/ldap-server";

const entryOf = (attributes: Parameters<typeof entryAnswer>[1]["attributes"]) => {
  const read = readMessage(entryAnswer(7, { dn: "cn=a,dc=x", attributes }));
  if (read.kind !== "entry") throw new Error("expected an entry");
  return read;
};

describe("an entry", () => {
  test("has its name, its attributes and their bytes", () => {
    const { id, entry } = entryOf({ cn: ["a", "b"], photo: [Buffer.from([0, 255])], empty: [] });
    expect(id).toBe(7);
    expect(entry.dn).toBe("cn=a,dc=x");
    expect(entry.attributes.map(({ name, values }) => [name, values.map((value) => value.toString("hex"))])).toEqual([
      ["cn", ["61", "62"]],
      ["photo", ["00ff"]],
      ["empty", []],
    ]);
  });

  // A server may send one attribute in two parts, which hold all of its values together.
  test("has an attribute once, with the values of each part that came", () => {
    const part = (name: string, ...values: readonly string[]): Buffer =>
      tlv(0x30, tlv(0x04, name), tlv(0x31, ...values.map((value) => tlv(0x04, value))));
    const parts = tlv(
      0x30,
      part("mail", "a@x", "b@x"),
      part("cn", "a"),
      part("Mail", "c@x"),
      part("mail;lang-tr", "d"),
    );
    const read = readMessage(tlv(0x30, int(7), tlv(0x64, tlv(0x04, "cn=a,dc=x"), parts)));
    expect(
      read.kind === "entry" && read.entry.attributes.map(({ name, values }) => [name, values.map(String)]),
    ).toEqual([
      ["mail", ["a@x", "b@x", "c@x"]],
      ["cn", ["a"]],
      ["mail;lang-tr", ["d"]],
    ]);
  });

  // No other module sees a value of an attribute that holds password data: it is let go as the message is read.
  test.each(["userPassword", "USERPASSWORD", "userPassword;lang-tr", "2.5.4.35", "unicodePwd", "my-app-secret"])(
    "keeps the name of %s and no value of it",
    (name) => {
      const { entry } = entryOf({ cn: ["a"], [name]: ["a-word-nobody-sees"] });
      expect(entry.withheld).toEqual([name]);
      expect(JSON.stringify(entry)).not.toContain(
        Buffer.from("a-word-nobody-sees").toJSON().data.slice(0, 5).join(","),
      );
      expect(entry.attributes.map((attribute) => attribute.name)).toEqual(["cn"]);
    },
  );

  test("of 200,000 values is read, and one more is refused", () => {
    const values = (count: number): string[] => Array(count).fill("");
    expect(entryOf({ member: values(BOUNDS.entryValues) }).entry.attributes[0]?.values).toHaveLength(200_000);
    expect(() => entryOf({ member: values(150_000), owner: values(50_001) })).toThrow("more than 200,000 values");
  });
});

describe("a result", () => {
  test("has its code, its texts, its referrals and what a next page is asked for with", () => {
    const bytes = resultAnswer(3, 0x65, {
      code: 10,
      matched: "dc=x",
      text: "elsewhere",
      referrals: ["ldap://a/", "ldap://b/"],
      cookie: "next",
    });
    expect(readMessage(bytes)).toEqual({
      id: 3,
      kind: "done",
      result: {
        code: 10,
        matched: "dc=x",
        text: "elsewhere",
        referrals: ["ldap://a/", "ldap://b/"],
        cookie: Buffer.from("next"),
      },
    });
  });

  test("of an extended request has a name and a value", () => {
    expect(readMessage(resultAnswer(0, 0x78, { name: "1.2.3", value: "dn:uid=a" }))).toMatchObject({
      kind: "extended",
      result: { name: "1.2.3", value: "dn:uid=a" },
    });
  });

  test("without a page has no place to go on from, and the last page has an empty one", () => {
    expect(readMessage(resultAnswer(1, 0x65))).not.toHaveProperty("result.cookie");
    expect(readMessage(resultAnswer(1, 0x65, { cookie: "" }))).toHaveProperty("result.cookie", Buffer.alloc(0));
  });
});

test("a reference and an intermediate answer are read as such", () => {
  expect(readMessage(referenceAnswer(4, "ldap://a/dc=x"))).toEqual({
    id: 4,
    kind: "reference",
    addresses: ["ldap://a/dc=x"],
  });
  expect(readMessage(tlv(0x30, int(4), tlv(0x79)))).toEqual({ id: 4, kind: "intermediate" });
});

test.each([
  ["a result without its text", tlv(0x30, int(1), tlv(0x65, int(0, 0x0a), tlv(0x04, "")))],
  ["a result without anything", tlv(0x30, int(1), tlv(0x65))],
  ["an entry without its list", tlv(0x30, int(1), tlv(0x64, tlv(0x04, "dc=x")))],
  ["an entry with a part too many", tlv(0x30, int(1), tlv(0x64, tlv(0x04, "dc=x"), tlv(0x30), tlv(0x30)))],
  [
    "an attribute without its values",
    tlv(0x30, int(1), tlv(0x64, tlv(0x04, "a"), tlv(0x30, tlv(0x30, tlv(0x04, "cn"))))),
  ],
  ["a message without an answer", tlv(0x30, int(1))],
  ["a request", tlv(0x30, int(1), tlv(0x63))],
  ["a number that is no number", tlv(0x30, tlv(0x04, "1"), tlv(0x65))],
])("%s is no answer of LDAP", (_, bytes) => {
  expect(() => readMessage(bytes)).toThrow("This is no LDAP server");
});

test("an answer that is cut at any byte is refused and never read as another", () => {
  const whole = entryAnswer(1, { dn: "cn=a", attributes: { cn: ["a", "b"] } });
  for (let at = 0; at < whole.length; at += 1) {
    expect(() => readMessage(whole.subarray(0, at))).toThrow("This is no LDAP server");
  }
});
