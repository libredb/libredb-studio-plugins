/**
 * The pages of a result: that each entry is answered once over any cut of them, what ends a result and when that is
 * said, and what becomes of the connection a result goes on with.
 */
import { describe, expect, test } from "bun:test";
import { type PageBound, pumpPage } from "@libredb/provider-sdk/calls";
import { BOUNDS } from "../../src/bounds";
import type { LdapError } from "../../src/errors";
import { EVERY_ENTRY } from "../../src/filter";
import { type PagedReadInput, pagedRead } from "../../src/pages";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import {
  BASE,
  type DirectoryEntry,
  entryAnswer,
  referenceAnswer,
  resultAnswer,
  type Script,
} from "../helpers/ldap-server";
import { clientOf, failure, scripted, timeOf } from "../helpers/line";
import { callContext } from "../helpers/served";

const people = (count: number, more: (at: number) => DirectoryEntry["attributes"] = () => ({})): DirectoryEntry[] =>
  Array.from({ length: count }, (_, at) => ({
    dn: `uid=p${at},${BASE}`,
    attributes: { uid: [`p${at}`], ...more(at) },
  }));

const PLENTY = { maxRows: 100_000, maxBytes: 64 * 1_048_576 };

interface Asked {
  readonly size?: number;
  readonly most?: number;
  readonly attributes?: readonly string[];
  readonly scope?: PagedReadInput["search"]["scope"];
  readonly whyEmpty?: PagedReadInput["whyEmpty"];
}

async function table(script: Script, asked: Asked = {}) {
  const server = await scripted(script);
  const client = clientOf(server.port);
  const positions = createPositions();
  const runs = createRuns();
  const { size = 100, most, attributes = [], scope = "sub", whyEmpty = async () => ["Nothing was found."] } = asked;
  const source = (page: PageBound) => {
    const run = runs.start(undefined);
    return pagedRead({
      reader: client.reader(timeOf({ signal: run.signal })),
      positions,
      run,
      statement: "ldapsearch",
      page,
      search: {
        base: BASE,
        scope,
        filter: EVERY_ENTRY.bytes,
        attributes,
        ...(most === undefined ? {} : { sizeLimit: most }),
      },
      size,
      most,
      whyEmpty,
    });
  };
  /** One page as the host reads it: the numbers of its entries, and what was said at its end. */
  async function page(offset: number, limit: number, maxBytes: number = PLENTY.maxBytes) {
    const read = await pumpPage(
      await source({ limit, offset }),
      { maxRows: limit, maxBytes, batchMaxBytes: 1_048_576 },
      callContext(),
    );
    return {
      names: read.rows.map(([dn]) => Number(/^uid=p(\d+)/.exec(String(dn))?.[1])),
      end: read.end,
      bytes: read.bytes,
      rowCount: read.sourceEnd?.rowCount,
      notices: (read.sourceEnd?.warnings ?? []).map(({ message }) => message),
      bounded: read.sourceEnd?.boundApplied === true,
    };
  }
  return { server, client, positions, source, page };
}

const upTo = (count: number, from = 0): number[] => Array.from({ length: count - from }, (_, at) => at + from);

test("an answer that a limit ended before its first entry says that alone", async () => {
  for (const [code, sentence] of [
    [
      11,
      "The server stopped at a limit of its administrator. Entries may be missing. A filter on an indexed attribute reads less. The server says: no pages here",
    ],
    [3, "The server stopped at a time limit. Entries may be missing."],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
    const { page } = await table({ answers: ({ id }) => resultAnswer(id, 0x65, { code, text: "no pages here" }) });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await page(0, 10)).notices).toEqual([sentence]);
  }
});

describe("pages", () => {
  test.each([
    [1, 1],
    [1, 7],
    [3, 2],
    [7, 7],
    [10, 3],
    [25, 24],
    [25, 25],
    [25, 26],
    [200, 4],
  ])("of %i rows over pages of %i entries of the server answer each of 25 once", async (limit, size) => {
    const { page, server } = await table({ entries: people(25) }, { size });
    const names: number[] = [];
    for (let isOver = false; !isOver;) {
      // oxlint-disable-next-line no-await-in-loop -- each page starts where the one before it ended.
      const read = await page(names.length, limit);
      names.push(...read.names);
      isOver = read.names.length < limit;
    }
    expect(names).toEqual(upTo(25));
    expect(server.searches().length).toBeLessThanOrEqual(Math.ceil(25 / size) + 1);
  });

  test("ask the server for nothing while an entry is held", async () => {
    const { page, server } = await table({ entries: people(20) }, { size: 10 });
    await page(0, 3);
    await page(3, 3);
    expect(server.searches()).toHaveLength(1);
    await page(6, 5);
    expect(server.searches()).toHaveLength(2);
    expect(server.connections).toBe(1);
  });

  // The host leaves a row that is larger than what is left of its page to the next one, and asks for it again.
  test("the last entry that the host had no room for is answered by the next page", async () => {
    const { page } = await table({ entries: people(3, () => ({ note: ["n".repeat(2_000)] })) });
    const { bytes, ...whole } = await page(0, 10);
    expect(whole).toEqual({ names: [0, 1, 2], end: "done", rowCount: 3, notices: [], bounded: false });
    expect(await page(0, 10, bytes - 1)).toMatchObject({ names: [0, 1], end: "byte-limit", rowCount: 3, notices: [] });
    expect(await page(2, 10)).toMatchObject({ names: [2], end: "done", rowCount: 3 });
  });

  test("what ended the answer is said with the entry that was left and not before", async () => {
    const entries = people(3, () => ({ note: ["n".repeat(2_000)] }));
    const { page } = await table({ entries }, { most: 2 });
    const { bytes, notices } = await page(0, 10);
    expect(notices).toEqual(["The answer ends at -z 2; the server may have more."]);
    expect(await page(0, 10, bytes - 1)).toMatchObject({ names: [0], notices: [] });
    expect(await page(1, 10)).toMatchObject({ names: [1], notices });
  });

  test("a page behind one that was not kept is refused and nothing is sent", async () => {
    const { page, server } = await table({ entries: people(9) });
    await page(0, 20);
    const before = server.requests.length;
    const refused = await failure(page(9, 20));
    expect(refused).toMatchObject({ kind: "offset-unsupported" });
    expect(refused.message).toStartWith("This page can no longer be continued");
    expect(server.requests).toHaveLength(before);
  });
});

describe("the end of an answer", () => {
  test("is a count where the server gave all, also on the page before the last", async () => {
    const { page } = await table({ entries: people(5) });
    expect(await page(0, 3)).toMatchObject({ names: [0, 1, 2], rowCount: 5, notices: [] });
    expect(await page(3, 3)).toMatchObject({ names: [3, 4], rowCount: 5 });
  });

  test("at a limit of the server is said on the last page alone, and has no count", async () => {
    const { page } = await table({ entries: people(20), mostEntries: 10 }, { size: 5 });
    expect(await page(0, 6)).toMatchObject({ names: upTo(6), rowCount: undefined, notices: [] });
    const last = await page(6, 20);
    expect(last).toMatchObject({ names: upTo(10, 6), rowCount: undefined });
    expect(last.notices).toHaveLength(1);
    expect(last.notices[0]).toStartWith("The server ends an answer here for this sign-in (size limit).");
  });

  test.each([1, 4, 5, 6, 19])("at -z %i says that there are more", async (most) => {
    const { page, server } = await table({ entries: people(20) }, { size: 5, most });
    const read = await page(0, 100);
    expect(read.names).toEqual(upTo(most));
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0]).toBe(`The answer ends at -z ${most}; the server may have more.`);
    expect(Math.max(...server.searches().map(({ page: asked }) => asked?.size ?? 0))).toBeLessThanOrEqual(5);
  });

  test.each([20, 21])("at -z %i of 20 entries says nothing", async (most) => {
    const { page } = await table({ entries: people(20) }, { size: 7, most });
    expect(await page(0, 100)).toMatchObject({ names: upTo(20), rowCount: 20, notices: [] });
  });

  // A domain controller names a place to go on from also behind the one entry that such a search can have.
  test("at -z 1 of the base alone says nothing, and is a count", async () => {
    const answers: Script["answers"] = ({ id, name }) =>
      name === "search"
        ? [entryAnswer(id, people(1)[0] as DirectoryEntry), resultAnswer(id, 0x65, { cookie: "on" })]
        : "usual";
    const { page } = await table({ answers }, { scope: "base", most: 1 });
    expect(await page(0, 10)).toMatchObject({ names: [0], end: "done", rowCount: 1, notices: [] });
  });

  test("names the parts at other addresses once, over all pages", async () => {
    const answers: Script["answers"] = ({ id, name, page }) => {
      if (name !== "search") return "usual";
      const from = Number(page?.cookie.toString() || "0");
      return [
        entryAnswer(id, people(from + 1)[from] as DirectoryEntry),
        referenceAnswer(id, `ldap://user:word@other${from}.example.test/dc=x?sn`),
        resultAnswer(id, 0x65, { cookie: from === 2 ? "" : String(from + 1) }),
      ];
    };
    const { page } = await table({ answers });
    expect((await page(0, 2)).notices).toEqual([]);
    const { notices } = await page(2, 5);
    expect(notices).toEqual([
      "3 parts of this answer are at other addresses: ldap://other0.example.test/dc=x, ldap://other1.example.test/dc=x, ldap://other2.example.test/dc=x. They were not read.",
    ]);
  });

  test("without an entry says why, once", async () => {
    let times = 0;
    const whyEmpty = async () => {
      times += 1;
      return ["Nothing was found."];
    };
    const { page, positions } = await table(
      { answers: ({ id, name }) => (name === "search" ? resultAnswer(id, 0x65) : "usual") },
      { whyEmpty },
    );
    expect(await page(0, 10)).toMatchObject({ names: [], end: "done", rowCount: 0, notices: ["Nothing was found."] });
    expect(times).toBe(1);
    expect(() => positions.claim("ldapsearch", 0)).toThrow();
  });
});

describe("pages of the server without an entry", () => {
  const empties =
    (count: number, same = false): Script["answers"] =>
    ({ id, name, page }) => {
      if (name !== "search") return "usual";
      const at = Number(page?.cookie.toString() || "0");
      if (at < count) return resultAnswer(id, 0x65, { cookie: same && at > 0 ? String(at) : String(at + 1) });
      return [entryAnswer(id, people(1)[0] as DirectoryEntry), resultAnswer(id, 0x65, { cookie: "" })];
    };

  test("are followed to the next entry", async () => {
    const { page, server } = await table({ answers: empties(20) });
    expect(await page(0, 10)).toMatchObject({ names: [0], rowCount: 1 });
    expect(server.searches()).toHaveLength(21);
  });

  test("end the call where the place does not move, or after a hundred", async () => {
    const still = await table({ answers: empties(50, true) });
    expect(await failure(still.page(0, 10))).toMatchObject({ kind: "connection" });
    expect(still.server.searches()).toHaveLength(2);
    const long = await table({ answers: empties(1_000) });
    expect(await failure(long.page(0, 10))).toMatchObject({ kind: "connection" });
    expect(long.server.searches()).toHaveLength(BOUNDS.emptyPages + 1);
  });
});

describe("the connection of a result", () => {
  test("goes back to the session behind the last entry and is used again", async () => {
    const { page, server } = await table({ entries: people(5) });
    await page(0, 10);
    await page(0, 10);
    expect(server.connections).toBe(1);
  });

  test("is its own while it goes on, and ends where the statement is begun again", async () => {
    const { page, server } = await table({ entries: people(50) }, { size: 10 });
    await page(0, 5);
    await page(0, 5);
    await Bun.sleep(20);
    expect([server.connections, server.open]).toEqual([2, 1]);
  });

  test("ends with a page that failed, whose result is then over", async () => {
    const { page, server } = await table(
      {
        entries: people(50),
        answers: ({ page: asked, id }) =>
          asked?.cookie.toString() === "10" ? resultAnswer(id, 0x65, { code: 80, text: "broken" }) : "usual",
      },
      { size: 10 },
    );
    await page(0, 10);
    expect((await failure(page(10, 10))).message).toContain("code 80");
    expect((await failure(page(10, 10))).message).toStartWith("This page can no longer be continued");
    await Bun.sleep(20);
    expect(server.open).toBe(0);
  });

  test("ends with a cancel of the page that is out", async () => {
    const { server, source } = await table(
      { entries: people(50), answers: ({ page: asked }) => (asked?.cookie.toString() === "10" ? "silent" : "usual") },
      { size: 10 },
    );
    const open = await source({ limit: 20, offset: 0 });
    const limit = { maxRows: 20, maxBytes: PLENTY.maxBytes, measure: () => 1 };
    expect((await open.next(limit)).rows).toHaveLength(10);
    const pull = open.next(limit).catch((error: LdapError) => error.message);
    await Bun.sleep(20);
    const end = await open.close();
    expect(end).toEqual({});
    expect(await pull).toBeString();
    await Bun.sleep(20);
    expect(server.open).toBe(0);
  });
});

describe("the bounds of a call", () => {
  test("end a page at 32 MiB with the entries that came, and the next page says it is over", async () => {
    const note = Buffer.alloc(1_048_576, "a");
    const { page, server } = await table({ entries: people(60, () => ({ photo: [note] })) }, { size: 4 });
    const read = await page(0, 60);
    expect(read.names.length).toBeGreaterThan(20);
    expect(read.names.length).toBeLessThan(33);
    expect(read).toMatchObject({ bounded: true, rowCount: undefined });
    expect(read.notices.at(-1)).toBe("The answer passed 32 MiB. Name fewer attributes, or a smaller -z.");
    await Bun.sleep(20);
    expect(server.open).toBe(0);
  }, 30_000);

  test("end an answer without pages at 100,000 rows, and say so", async () => {
    const all = people(1);
    const many = Buffer.concat(Array.from({ length: 10_000 }, () => entryAnswer(2, all[0] as DirectoryEntry)));
    let at = 0;
    const { source } = await table(
      {
        answers: ({ name, id }) => {
          if (name !== "search") return "usual";
          at += 1;
          const entries =
            at === 1
              ? Buffer.concat(Array.from({ length: 10_000 }, () => entryAnswer(id, all[0] as DirectoryEntry)))
              : Buffer.from(
                  many.toString("latin1").replaceAll("\x02\x01\x02\x64", `\x02\x01${String.fromCharCode(id)}\x64`),
                  "latin1",
                );
          return [entries, resultAnswer(id, 0x65, { cookie: String(at) })];
        },
      },
      { size: 10_000 },
    );
    const read = await pumpPage(
      await source({ unlimited: true }),
      { maxRows: 200_000, maxBytes: 64 * 1_048_576, batchMaxBytes: 1_048_576 },
      callContext(),
    );
    expect(read.rows).toHaveLength(100_000);
    expect(read.sourceEnd?.boundApplied).toBe(true);
    expect(read.sourceEnd?.warnings?.map(({ message }) => message)).toHaveLength(1);
  }, 30_000);
});
