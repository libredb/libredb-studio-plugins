/**
 * What a server can make the package hold, each case in a process of its own with a limit on its memory and its time:
 * a size that is stated takes nothing, an answer without an end is ended, and a text that is made to be slow is not.
 */
import { expect, test } from "bun:test";
import path from "node:path";
import { entryAnswer, int, resultAnswer, type Script, type Sent, tlv } from "../helpers/ldap-server";
import { scripted } from "../helpers/line";
import { runUnderNode } from "../helpers/node-child";

const CHILD = path.join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const MIB = 1_048_576;
const BOUND_MS = 40_000;

/** Everything but the server's own entry is answered with `bytes`, again and again where `isEndless`. */
const answering = (bytes: (sent: Sent) => Buffer, isEndless = false): Script => ({
  answers: (sent) => {
    if (sent.name !== "search" || sent.base === "") return "usual";
    const one = bytes(sent);
    return isEndless ? Array.from({ length: Math.ceil((64 * MIB) / one.length) }, () => one) : one;
  },
});

/** One attribute of `count` values, each of no byte. */
const values =
  (count: number) =>
  (id: number, name = "member"): Buffer =>
    tlv(
      0x30,
      int(id),
      tlv(
        0x64,
        tlv(0x04, "cn=a,dc=x"),
        tlv(0x30, tlv(0x30, tlv(0x04, name), tlv(0x31, Buffer.alloc(2 * count, "\x04\0")))),
      ),
    );

const attributes = (id: number): Buffer => {
  const each = tlv(0x30, tlv(0x04, "a"), tlv(0x31));
  return tlv(0x30, int(id), tlv(0x64, tlv(0x04, "cn=a,dc=x"), tlv(0x30, Buffer.alloc(each.length * 1_000_000, each))));
};

const person = (id: number): Buffer =>
  Buffer.concat(
    Array.from({ length: 500 }, (_, at) => entryAnswer(id, { dn: `cn=${at},dc=x`, attributes: { cn: [String(at)] } })),
  );

const photo = (id: number): Buffer => entryAnswer(id, { dn: "cn=a,dc=x", attributes: { photo: ["x".repeat(MIB)] } });

/** Octet strings of `text`, as many as 15 MiB hold. */
const filled = (text: string): Buffer => {
  const each = tlv(0x04, text);
  return Buffer.alloc(Math.floor((15 * MIB) / each.length) * each.length, each);
};
const ok = [tlv(0x0a, Buffer.from([0])), tlv(0x04, ""), tlv(0x04, "")];
const ended = (sent: Sent): Buffer => resultAnswer(sent.id, 0x65);

/** An entry whose name is `part` again and again. */
const named =
  (part: string) =>
  (sent: Sent): Buffer =>
    Buffer.concat([
      entryAnswer(sent.id, { dn: `a=${part.repeat(Math.floor((15 * MIB) / part.length))},dc=x`, attributes: {} }),
      ended(sent),
    ]);

/** 30,000 classes below one that has 1,000 attributes. */
const SCHEMA = {
  dn: "cn=schema",
  attributes: {
    objectClass: ["subschema"],
    objectClasses: [
      `( 1.1 NAME 'wide' MAY ( ${Array.from({ length: 1_000 }, (_, at) => `a${at}`).join(" $ ")} ) )`,
      ...Array.from({ length: 30_000 }, (_, at) => `( 1.2.${at} NAME 'c${String(at).padStart(5, "0")}' SUP wide )`),
    ],
  },
};

/** A class that stands below 2,000,000 names. */
const BELOW_MANY = {
  dn: "cn=schema",
  attributes: {
    objectClass: ["subschema"],
    objectClasses: [`( 1.1 NAME 'low' SUP ( ${"a $ ".repeat(2_000_000)}a ) )`],
  },
};

const NOT_LDAP = "This is no LDAP server, or its answer breaks the protocol. Check Host and Port.";
const NOTHING = "0 rows. No entry was found. A directory also answers so where this sign-in may not read the entries.";
const TOO_LARGE =
  "An entry of this answer is larger than 16 MiB. Name the attributes to read, without the one that is so large.";
const TOO_LONG =
  "An entry holds more than 200,000 values. Name the attributes to read, without the one that is so long.";
const TOO_MUCH = "The answer passed 32 MiB. Name fewer attributes, or a smaller -z.";

const cases: readonly (readonly [string, string, Script, string | RegExp, number])[] = [
  ["1,000 messages of 15 MiB that are stated and not sent", "stated", {}, "open", 48],
  ["a message of 2 GiB", "tooLong", {}, TOO_LARGE, 32],
  ["294 texts of 64 KiB", "texts", {}, "read", 400],
  ["an entry of 8,000,000 values", "run", answering(({ id }) => values(8_000_000 - 1_000)(id)), TOO_LONG, 150],
  [
    "an entry of 200,000 values",
    "run",
    answering(({ id }) => Buffer.concat([values(200_000)(id), resultAnswer(id, 0x65)])),
    "1 rows. member: not all values are shown.",
    150,
  ],
  ["an entry of 1,000,000 attributes", "run", answering(({ id }) => attributes(id)), TOO_LONG, 150],
  [
    "entries without an end",
    "run",
    answering(({ id }) => person(id), true),
    "100000 rows. A result ends at 100,000 entries here. Narrow the filter or the base.",
    500,
  ],
  [
    "entries of 1 MiB without an end",
    "run",
    answering(({ id }) => photo(id), true),
    `31 rows. photo: not all values are shown. ${TOO_MUCH}`,
    300,
  ],
  [
    "messages that say nothing, without an end",
    "run",
    answering(({ id }) => Buffer.concat(Array<Buffer>(5_000).fill(tlv(0x30, int(id), tlv(0x79)))), true),
    TOO_MUCH,
    150,
  ],
  [
    "a level without an end",
    "level",
    answering(({ id }) => person(id), true),
    /^500 keys\. This level has more than 10,000 entries\./,
    500,
  ],
  [
    "30,000 classes of 1,000 attributes",
    "schema",
    { entries: [SCHEMA] },
    "200 classes, 200200 columns. The first 200 by name are described.",
    150,
  ],
  [
    "an entry with 7,000,000 parts behind its two",
    "run",
    answering(({ id }) => tlv(0x30, int(id), tlv(0x64, tlv(0x04, "dc=x"), tlv(0x30), filled("")))),
    NOT_LDAP,
    150,
  ],
  [
    "a result with 7,000,000 parts",
    "run",
    answering(({ id }) => tlv(0x30, int(id), tlv(0x65, ...ok, filled("")))),
    NOT_LDAP,
    150,
  ],
  [
    "a control with 7,000,000 parts",
    "run",
    answering(({ id }) =>
      tlv(0x30, int(id), tlv(0x65, ...ok), tlv(0xa0, tlv(0x30, tlv(0x04, "1.2.840.113556.1.4.319"), filled("")))),
    ),
    NOT_LDAP,
    150,
  ],
  [
    "a reference with 3,900,000 addresses",
    "run",
    answering((sent) => Buffer.concat([tlv(0x30, int(sent.id), tlv(0x73, filled("ab"))), ended(sent)])),
    `${NOTHING} 1 part of this answer is at another address. It was not read.`,
    150,
  ],
  [
    "references without an end",
    "run",
    answering(({ id }) => Buffer.alloc(7 * 100_000, tlv(0x30, int(id), tlv(0x73))), true),
    /^The answer (?:holds too many values at once|passed 32 MiB)\. Name fewer attributes, or a smaller -z\.$/,
    250,
  ],
  ["a level with a name of 5,000,000 escaped bytes", "level", answering(named("\\61")), "0 keys. ", 150],
  ["a level with a name of 5,000,000 parts", "level", answering(named("+a=")), "0 keys. ", 150],
  ["a level with a name of 5,000,000 names", "level", answering(named(",a=")), "0 keys. ", 150],
  ["a class below 2,000,000 names", "schema", { entries: [BELOW_MANY] }, "1 classes, 1 columns. ", 700],
];

test.each(cases)(
  "%s",
  async (_, name, script, outcome, most) => {
    const { port } = await scripted(script);
    const told = (await runUnderNode(CHILD, [name, String(port)], { heapMiB: 512, timeoutMs: 30_000 })) as {
      readonly outcome: string;
      readonly grew: number;
    };
    if (typeof outcome === "string") expect(told.outcome).toBe(outcome);
    else expect(told.outcome).toMatch(outcome);
    expect(told.grew).toBeLessThan(most);
  },
  BOUND_MS,
);
