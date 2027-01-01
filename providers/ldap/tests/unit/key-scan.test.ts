/** The key browser's levels: every entry once over any page size, names that need an escape, and what is left out. */
import { describe, expect, test } from "bun:test";
import type { KeyScanAnswer, KeyScanRequest } from "@libredb/provider-sdk/calls";
import { parseDn, writeDn } from "../../src/dn";
import { dnOf, isEntryKey } from "../../src/entry-keys";
import { keyScanPage } from "../../src/key-scan";
import { createKeptLevel, typedFilter } from "../../src/level";
import { readRoot } from "../../src/root";
import { BASE, type DirectoryEntry, entryAnswer, ROOT, resultAnswer, type Script, tlv } from "../helpers/ldap-server";
import { ANONYMOUS, failure, type LineOptions, readerOn } from "../helpers/line";
import { ODD_VALUES } from "../helpers/names";

const entry = (dn: string, attributes: DirectoryEntry["attributes"] = {}): DirectoryEntry => ({
  dn,
  attributes: { objectClass: ["top", "person"], ...attributes },
});
const TOP = entry(BASE, { objectClass: ["top", "domain"], hasSubordinates: ["TRUE"] });

async function browser(script: Script, options: LineOptions = {}, keptMs?: number) {
  const { server, reader } = await readerOn({ ...script, entries: [TOP, ...(script.entries ?? [])] }, options);
  const root = await readRoot(reader);
  const kept = createKeptLevel(keptMs);
  const scan = (request: Partial<KeyScanRequest>) =>
    keyScanPage(reader, root, kept, { cursor: "0", count: 200, level: true, ...request });
  /** Every page of a level, each of `count` keys at most. */
  async function walk(pattern: string, count: number): Promise<readonly KeyScanAnswer[]> {
    const pages: KeyScanAnswer[] = [];
    for (let cursor: string | undefined = "0"; cursor !== undefined && pages.length < 200;) {
      // oxlint-disable-next-line no-await-in-loop -- each page starts behind the one before it.
      const page: KeyScanAnswer = await scan({ pattern, count, cursor });
      pages.push(page);
      cursor = page.cursor === "0" ? undefined : page.cursor;
    }
    return pages;
  }
  return { server, scan, walk, asked: () => server.searches().length - 1 };
}

describe("the first level", () => {
  test("is the naming contexts of the server, and asks for nothing", async () => {
    const { scan, asked } = await browser({ root: { ...ROOT, namingContexts: ["o=Two / Parts,c=US", BASE, ""] } });
    expect(await scan({})).toEqual({
      keys: ["dc=example,dc=test", "o=Two \\2f Parts,c=US"],
      prefixes: ["dc=example,dc=test/", "o=Two \\2f Parts,c=US/"],
      types: { "dc=example,dc=test": "context", "o=Two \\2f Parts,c=US": "context" },
      total: 0,
      cursor: "0",
    });
    expect(asked()).toBe(0);
  });

  test("has the Base DN beside them where it is none of them", async () => {
    const of = async (database: string) =>
      (await (await browser({}, { connection: { ...ANONYMOUS, database } })).scan({})).keys;
    expect(await of("DC=Example, dc=test")).toEqual([BASE]);
    expect(await of(`ou=people,${BASE}`)).toEqual([BASE, `ou=people,${BASE}`]);
  });

  test("says so where the server names none", async () => {
    const { scan } = await browser({ root: { objectClass: ["top"] } });
    expect(await scan({})).toMatchObject({
      keys: [],
      readOutcome: {
        scope: "unknown",
        endReason: "The server names no naming context to this sign-in. Set a Base DN.",
      },
    });
  });
});

describe("a level", () => {
  const ODD = ODD_VALUES.map((value) =>
    entry(writeDn([[{ type: "cn", value: Buffer.from(value) }], ...parseDn(BASE)])),
  );

  test.each([2, 3, 7, 200])("holds each entry once over pages of %i, in one order", async (count) => {
    const { walk, asked } = await browser({ entries: [...ODD, entry(`ou=below,cn=x,${BASE}`)] });
    const pages = await walk(`${BASE}/`, count);
    const keys = pages.flatMap((page) => page.keys);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(keys.toSorted());
    expect(keys.map(dnOf).toSorted()).toEqual(ODD.map(({ dn }) => dn).toSorted());
    for (const page of pages) expect(page.keys.length + page.prefixes!.length).toBeLessThanOrEqual(count);
    // The level is read once for all of its pages.
    expect(asked()).toBe(1);
  });

  test("goes on behind a name where it is not held any more", async () => {
    const { walk, asked } = await browser({ entries: ODD }, {}, 0);
    expect((await walk(`${BASE}/`, 5)).flatMap((page) => page.keys)).toHaveLength(ODD.length);
    expect(asked()).toBeGreaterThan(3);
  });

  test("goes down by the key of an entry, whatever its name holds", async () => {
    const above = `cn=Smith\\, Ada \\2f x,${BASE}`;
    const { scan } = await browser({ entries: [entry(above), entry(`uid=a,${above}`)] });
    expect((await scan({ pattern: `${BASE}/` })).keys).toEqual([`${BASE}/cn=Smith\\, Ada \\2f x`]);
    expect((await scan({ pattern: `${BASE}/cn=Smith\\, Ada \\2f x/` })).keys).toEqual([
      `${BASE}/cn=Smith\\, Ada \\2f x/uid=a`,
    ]);
  });

  test("fails where the server names the same place again and no entry", async () => {
    const { scan, asked } = await browser({
      answers: ({ id, base }) => (base === BASE ? resultAnswer(id, 0x65, { cookie: "here" }) : "usual"),
    });
    expect(await failure(scan({ pattern: `${BASE}/` }))).toMatchObject({ kind: "connection" });
    expect(asked()).toBe(2);
  });

  test("is opened anew by its first page", async () => {
    const { scan, asked } = await browser({ entries: ODD });
    await scan({ pattern: `${BASE}/` });
    await scan({ pattern: `${BASE}/` });
    expect(asked()).toBe(2);
  });
});

describe("an entry of a level", () => {
  const typed = async (attributes: DirectoryEntry["attributes"]) => {
    const { scan } = await browser({ entries: [{ dn: `cn=a,${BASE}`, attributes }] });
    const { types, prefixes } = await scan({ pattern: `${BASE}/` });
    return [types?.[`${BASE}/cn=a`], prefixes?.length === 1];
  };

  test.each([
    [{ objectClass: ["top", "organizationalUnit"], hasSubordinates: ["TRUE"] }, "organizationalUnit", true],
    [{ objectClass: ["organizationalUnit"], hasSubordinates: ["FALSE"] }, "organizationalUnit", false],
    // Where the server does not say, a person, a contact or a group has nothing below it.
    [{ objectClass: ["top", "person", "organizationalPerson", "user"] }, "user", false],
    [{ objectClass: ["top", "person", "organizationalPerson", "user", "computer"] }, "computer", true],
    [{ objectClass: ["top", "group"] }, "group", false],
    [{ objectClass: ["top", "container"] }, "container", true],
    [{ objectClass: ["inetOrgPerson", "person", "top"] }, "inetOrgPerson", false],
    [{ objectClass: ["top", "aClassOfTheirOwn"], hasSubordinates: ["FALSE"] }, "aClassOfTheirOwn", false],
    [{ objectClass: ["referral", "extensibleObject"] }, "referral", false],
    [{ objectClass: [`a${"b".repeat(64)}`], hasSubordinates: ["FALSE"] }, "entry", false],
    [{ objectClass: [`a\nb`], hasSubordinates: ["FALSE"] }, "entry", false],
    [{ hasSubordinates: ["FALSE"] }, "entry", false],
  ] as const)("%j is %s, and a folder: %p", async (attributes, type, isFolder) => {
    expect(await typed(attributes as never)).toEqual([type, isFolder]);
  });
});

describe("what is typed", () => {
  const people = ["ab", "abc", "Abd", "b"].map((uid) =>
    entry(`uid=${uid},${BASE}`, { uid: [uid], hasSubordinates: ["FALSE"] }),
  );

  test("is asked for as a filter, and what differs in capitals is counted", async () => {
    const { scan, server } = await browser({ entries: people });
    expect(await scan({ pattern: `${BASE}/uid=ab` })).toMatchObject({
      keys: [`${BASE}/uid=ab`, `${BASE}/uid=abc`],
      skipped: { count: 1, reason: "Names that differ in capitals from what was typed." },
    });
    expect(server.searches().at(-1)?.filter.tag).toBe(0xa4);
    expect(server.searches()).toHaveLength(2);
  });

  test("is looked for in the whole level where the filter finds nothing or is not taken", async () => {
    for (const answers of [
      ({ id, filter }) => (filter.tag === 0xa4 ? resultAnswer(id, 0x65) : "usual"),
      ({ id, filter }) => (filter.tag === 0xa4 ? resultAnswer(id, 0x65, { code: 18 }) : "usual"),
    ] satisfies NonNullable<Script["answers"]>[]) {
      // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
      const { scan, server } = await browser({ entries: people, answers });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await scan({ pattern: `${BASE}/uid=ab` })).keys).toHaveLength(2);
      expect(server.searches().map(({ filter }) => filter.tag)).toEqual([0x87, 0xa4, 0x87]);
    }
  });

  test("that fails otherwise is the failure of the level", async () => {
    const { scan } = await browser({
      answers: ({ id, filter }) => (filter.tag === 0xa4 ? resultAnswer(id, 0x65, { code: 50 }) : "usual"),
    });
    expect(await failure(scan({ pattern: `${BASE}/uid=ab` }))).toMatchObject({
      message: "The server wants a sign-in for this.",
    });
  });

  // Security: what is typed in the key browser compares with no closed attribute either.
  test.each(["userPassword=a", "USERPASSWORD=a", "unicodePwd=a", "2.5.4.35=a", "my-secret=a"])(
    "%s is asked for in no filter",
    async (typed) => {
      expect(typedFilter(typed)).toBeUndefined();
      const { scan, server } = await browser({ entries: people });
      expect((await scan({ pattern: `${BASE}/${typed}` })).keys).toEqual([]);
      expect(server.searches().map(({ filter }) => filter.tag)).toEqual([0x87, 0x87]);
    },
  );

  test.each([
    ["u", undefined],
    ["uid", undefined],
    ["uid=", undefined],
    ["uid=a", "a"],
    ["uid=a\\", "a"],
    ["uid=a\\2", "a"],
    ["uid=a\\2f", "a/"],
    ["uid=a\\\\", "a\\"],
    ["uid=a\\, b", "a, b"],
    ["uid=#61", undefined],
    ["uid=\\#6", "#6"],
  ])("%s is the start of %p", (typed, value) => {
    const filter = typedFilter(typed);
    if (value === undefined) expect(filter).toBeUndefined();
    else expect(filter).toEqual(tlv(0xa4, tlv(0x04, "uid"), tlv(0x30, tlv(0x80, value))));
  });
});

describe("a level that is not whole", () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, at) =>
      entry(`uid=p${String(at).padStart(5, "0")},${BASE}`, { hasSubordinates: ["FALSE"] }),
    );

  test("has 10,000 entries without a word, and one more with one, on each page", async () => {
    const full = await browser({ entries: many(10_000) });
    expect((await full.scan({ pattern: `${BASE}/` })).readOutcome).toBeUndefined();
    expect(full.asked()).toBe(10);
    const over = await browser({ entries: many(10_001) });
    const first = await over.scan({ pattern: `${BASE}/`, count: 1_000 });
    const second = await over.scan({ pattern: `${BASE}/`, count: 1_000, cursor: first.cursor });
    for (const page of [first, second]) {
      expect(page.keys).toHaveLength(1_000);
      expect(page.readOutcome).toEqual({
        scope: "incomplete",
        endReason: "This level has more than 10,000 entries. Type the start of a name, such as uid=ab.",
      });
    }
  }, 30_000);

  test.each([
    [4, "The server ends an answer here for this sign-in (size limit)."],
    [3, "The server stopped at a time limit."],
    [11, "The server stopped at a limit of its administrator."],
    [80, "The server ended this level with code 80."],
  ])("by code %i of the server says so and shows what came", async (code, sentence) => {
    const { scan } = await browser({
      answers: ({ id, base }) =>
        base === "" ? "usual" : [entryAnswer(id, entry(`uid=a,${BASE}`)), resultAnswer(id, 0x65, { code })],
    });
    const page = await scan({ pattern: `${BASE}/` });
    expect(page.keys).toHaveLength(1);
    expect(page.readOutcome).toMatchObject({ scope: "incomplete" });
    expect(page.readOutcome?.endReason).toStartWith(sentence);
  });

  test("by what the server gave of another level counts it", async () => {
    const { scan } = await browser({
      answers: ({ id, base }) =>
        base === ""
          ? "usual"
          : [
              entryAnswer(id, entry(`uid=a,${BASE}`)),
              entryAnswer(id, entry(BASE)),
              entryAnswer(id, entry(`uid=b,ou=x,${BASE}`)),
              entryAnswer(id, entry("no name")),
              resultAnswer(id, 0x65),
            ],
    });
    expect(await scan({ pattern: `${BASE}/` })).toMatchObject({
      keys: [`${BASE}/uid=a`],
      skipped: { count: 3, reason: "Entries of another level." },
    });
  });
});

describe("a request the browser was not handed", () => {
  const cursor = (name: string): string => `after:${Buffer.from(name).toString("base64url")}`;

  test.each([
    { level: undefined as never },
    { pattern: `${BASE}/`, count: 1 },
    { pattern: "/" },
    { pattern: "no name/" },
    { pattern: `${BASE}//` },
    { pattern: `${BASE}/`, cursor: "1" },
    { pattern: `${BASE}/`, cursor: "after:" },
    { pattern: `${BASE}/`, cursor: cursor("a/b") },
    { pattern: `${BASE}/`, cursor: `${cursor("uid=a")}=` },
    { pattern: `${BASE}/uid=b`, cursor: cursor("uid=a") },
  ])("%j is refused before anything is sent", async (request) => {
    const { scan, asked } = await browser({});
    const refused = await failure(scan(request));
    expect(refused.kind).toBe("refused-before-send");
    expect(refused.message).toEndWith("Nothing was sent.");
    expect(asked()).toBe(0);
  });
});

test("a key of an entry is told from the name of a class", () => {
  expect([isEntryKey(BASE), isEntryKey("person")]).toEqual([true, false]);
  expect(dnOf(`${BASE}/ou=a/uid=b/`)).toBe(`uid=b,ou=a,${BASE}`);
});
