/** The page in the text: where it goes, what is left as it is, and that the rest is the user's to the byte. */
import { describe, expect, test } from "bun:test";
import { groupsKept, type Paged, withPage } from "../../src/limit";
import { readStatement } from "../../src/text";
import { random, search, tight } from "../helpers/texts";

const FIRST = { limit: 51, offset: 0 };
const page = (text: string, at: Parameters<typeof withPage>[1] = FIRST): Paged => withPage(readStatement(text), at);
const M = ";SHOW META";

describe("a search without a LIMIT gets one", () => {
  test.each([
    ["SELECT id FROM t", `SELECT id FROM t LIMIT 0,51${M}`],
    ["SELECT id FROM t /* c */ ;", `SELECT id FROM t LIMIT 0,51${M}`],
    ["SELECT id FROM t OPTION ranker=none", `SELECT id FROM t  LIMIT 0,51 OPTION ranker=none${M}`],
    ["SELECT id FROM t/* c */ OPTION ranker=none", `SELECT id FROM t/* c */  LIMIT 0,51 OPTION ranker=none${M}`],
    ["SELECT id FROM t FACET n LIMIT 5", `SELECT id FROM t  LIMIT 0,51 FACET n LIMIT 5${M}`],
    ["SELECT id FROM t /*+ NO_DOCIDINDEX(id) */", `SELECT id FROM t  LIMIT 0,51 /*+ NO_DOCIDINDEX(id) */${M}`],
    ["SELECT n*1.5FROM t", `SELECT n*1.5FROM t LIMIT 0,51${M}`],
    ["SELECT id FROM t WHERE f>1e+5FACET n", `SELECT id FROM t WHERE f>1e+5 LIMIT 0,51 FACET n${M}`],
    ["SELECT id FROM t WHERE option=5", `SELECT id FROM t WHERE option=5 LIMIT 0,51${M}`],
    ["SELECT id FROM t ORDER BY option ASC", `SELECT id FROM t ORDER BY option ASC LIMIT 0,51${M}`],
    [
      "SELECT j.limit, j.from x FROM t WHERE j.limit=5",
      `SELECT j.limit, j.from x FROM t WHERE j.limit=5 LIMIT 0,51${M}`,
    ],
    ["SELECT id FROM t WHERE s='LIMIT 5'", `SELECT id FROM t WHERE s='LIMIT 5' LIMIT 0,51${M}`],
    ["SELECT `limit` FROM t ORDER BY `limit` ASC", `SELECT \`limit\` FROM t ORDER BY \`limit\` ASC LIMIT 0,51${M}`],
    ["SELECT id FROM t WHERE id IN @limit", `SELECT id FROM t WHERE id IN @limit LIMIT 0,51${M}`],
  ])("%s", (text, sent) => {
    expect(page(text)).toMatchObject({ sent, applied: true, asksMeta: true, window: { offset: 0, limit: 51 } });
  });

  test.each([
    [{ offset: 949, limit: 51 }, "LIMIT 949,51"],
    [{ offset: 950, limit: 51 }, "LIMIT 950,51 OPTION max_matches=1001"],
    [{ offset: 999_950, limit: 51 }, "LIMIT 999950,51 OPTION max_matches=1000001"],
    [{ offset: 0, limit: 0 }, "LIMIT 0,0"],
    [{ unlimited: true }, "LIMIT 0,1000001 OPTION max_matches=1000001"],
  ] as const)("the page %j", (at, added) => {
    expect(page("SELECT id FROM t", at).sent).toBe(`SELECT id FROM t ${added}${M}`);
  });

  test("what the server has to keep goes in front of the settings that are there, and never beside its own", () => {
    const at = { offset: 1_000, limit: 51 };
    expect(page("SELECT id FROM t OPTION `ranker`=none", at).sent).toBe(
      `SELECT id FROM t  LIMIT 1000,51 OPTION max_matches=1051, \`ranker\`=none${M}`,
    );
    for (const own of ["max_matches=5", "ranker=none, MAX_MATCHES = 5", "ranker=none, `max_matches`=5"]) {
      expect(page(`SELECT id FROM t OPTION ${own}`, at).sent).toBe(`SELECT id FROM t  LIMIT 1000,51 OPTION ${own}${M}`);
    }
    // One of a FACET, or in brackets, is another's.
    expect(page("SELECT id FROM t OPTION field_weights=(max_matches=5) FACET n", at).sent).toContain(
      "max_matches=1051, field",
    );
  });

  test("a page past the last row this package asks for is refused", () => {
    for (const at of [
      { offset: 1_000_000, limit: 2 },
      { offset: 2 ** 53, limit: 1 },
    ]) {
      expect(() => page("SELECT id FROM t", at)).toThrow("Manticore keeps the rows of a search in memory");
    }
    expect(page("SHOW TABLES", { offset: 1_000_000, limit: 2 }).sent).toBe("SHOW TABLES");
  });
});

describe("a text is sent as it is", () => {
  test.each([
    ["SELECT id FROM t LIMIT 5", { offset: 0, limit: 5 }],
    ["SELECT id FROM t limit 5 , 6 OPTION ranker=none", { offset: 5, limit: 6 }],
    ["SELECT id FROM t LIMIT 5 OFFSET 6 FACET n", { offset: 6, limit: 5 }],
    ["SELECT id FROM t LIMIT 99999999999999999999", undefined],
    ["SELECT * FROM (SELECT id FROM t LIMIT 5) ORDER BY id DESC", undefined],
  ])("beside what is asked behind it: %s", (text, window) => {
    expect(page(text)).toEqual({
      sent: text + M,
      added: [{ at: text.length, text: M }],
      asksMeta: true,
      applied: false,
      window,
    });
  });

  test.each([
    ...["SELECT 1", "SELECT @@version", "SELECT REMOVE_REPEATS((SELECT id FROM t LIMIT 5), n, 0, 3)", "SHOW TABLES"],
    ...["SELECT * FROM information_schema.tables", "SELECT * FROM `information_schema` . tables", "CALL PQ('t','{}')"],
    ...["INSERT INTO t (id) VALUES (1)", "REPLACE INTO t SELECT id FROM b", "DELETE FROM t WHERE id=1"],
  ])("with nothing behind it: %s", (text) => {
    expect(page(text)).toEqual({ sent: text, added: [], asksMeta: false, applied: false, window: undefined });
  });
});

test("what is sent, without what was put in, is the user's text to the byte", () => {
  const next = random(7);
  const bounds = [0, 1, 19, 20, 21, 999, 1_000, 1_001, 999_999, 1_000_000];
  for (let each = 0; each < 4_000; each += 1) {
    const { text, limited, keeps } = search(next);
    const statement = readStatement(text);
    const offset = bounds[Math.floor(next() * bounds.length)] as number;
    const limit = Math.min(bounds[Math.floor(next() * bounds.length)] as number, 1_000_001 - offset);
    const { sent, added, applied } = withPage(statement, { offset, limit });
    expect(applied).toBe(!limited);
    let [back, moved] = ["", 0];
    let from = 0;
    for (const { at, text: piece } of added) {
      const place = at + moved;
      expect(sent.slice(place, place + piece.length)).toBe(piece);
      back += sent.slice(from, place);
      from = place + piece.length;
      moved += piece.length;
    }
    expect(back + sent.slice(from)).toBe(statement.text);
    expect(text).toContain(statement.text);
    // The server reads what was put in as what it is: one LIMIT, one max_matches, and one end.
    const again = readStatement(sent.slice(0, -M.length)).pieces.filter(({ depth }) => depth === 0);
    const facet = again.findIndex(({ kind, value }) => kind === "word" && value.toUpperCase() === "FACET");
    const own = facet === -1 ? again : again.slice(0, facet);
    const count = (name: string) =>
      own.filter(({ kind, value }) => (kind === "word" || kind === "name") && value.toLowerCase() === name).length;
    expect(count("limit")).toBe(1);
    expect(count("max_matches")).toBe(keeps !== undefined || (!limited && offset + limit > 1_000) ? 1 : 0);
  }
});

test("a text without the white space it does not need gets the same page at the same pieces", () => {
  const next = random(11);
  const read = (text: string, at: Parameters<typeof withPage>[1]) => {
    const statement = readStatement(text);
    const { added, ...rest } = withPage(statement, at);
    return {
      ...{ asksMeta: rest.asksMeta, applied: rest.applied, window: rest.window },
      pieces: statement.pieces.map(({ kind, value, depth }) => [kind, value, depth]),
      added: added.map(({ at: place, text: piece }) => [
        statement.pieces.filter(({ start }) => start < place).length,
        piece.trim(),
      ]),
    };
  };
  for (let each = 0; each < 4_000; each += 1) {
    const { text } = search(next);
    const at = { offset: each % 3 === 0 ? 990 : 0, limit: 51 };
    expect([text, read(tight(text), at)]).toEqual([text, read(text, at)]);
  }
});

describe("the groups the server keeps", () => {
  test.each([
    ["SELECT g, count(*) FROM t GROUP BY g", FIRST, 1_000],
    ["SELECT g, count(*) FROM t group /* c */ by g", { limit: 51, offset: 990 }, 1_041],
    ["SELECT g, count(*) FROM t GROUP BY g", { unlimited: true }, 1_000_001],
    ["SELECT g, count(*) FROM t GROUP BY g LIMIT 5000", FIRST, 1_000],
    ["SELECT g, count(*) FROM t GROUP 3 BY g OPTION ranker=none, `max_matches` = 20", FIRST, 20],
    ["SELECT id FROM t", FIRST, undefined],
    ["SELECT `group`, by FROM t WHERE s='GROUP BY g' FACET g ORDER BY g ASC", FIRST, undefined],
    ["SELECT * FROM (SELECT g FROM t GROUP BY g) ORDER BY g ASC", FIRST, undefined],
    ["SHOW TABLES", FIRST, undefined],
  ] as const)("of %s", (text, at, kept) => {
    expect(groupsKept(readStatement(text), page(text, at))).toBe(kept as number);
  });
});
