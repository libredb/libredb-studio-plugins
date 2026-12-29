/**
 * The gate: that a read-only connection runs what the server calls a read and nothing else, that no text naming a
 * function that acts, or one this package does not know, reaches the server, and that a doubt is a refusal.
 */
import { describe, expect, test } from "bun:test";
import type { Answer, QuestdbRequest } from "../../src/client";
import { QuestdbError } from "../../src/errors";
import { EFFECTS, READS } from "../../src/functions";
import { refuseWrite } from "../../src/read-only";
import { refusalOf } from "../../src/refusals";
import { captured, captures, VERSIONS } from "../helpers/captures";

const KNOWN = [...READS, ...EFFECTS];
const READ = { columns: [{ name: "x", type: "INT" }] };

interface Case {
  readonly readOnly?: boolean;
  readonly listed?: readonly string[] | Error;
  /** What the server says the text is: a body, or what the request fails with. */
  readonly is?: unknown;
}

/** Holds `text` to the gate; answers what it was refused with and what the server was asked. */
async function gate(text: string, { readOnly = true, listed = KNOWN, is = READ }: Case = {}) {
  const asked: QuestdbRequest[] = [];
  let lists = 0;
  const refused = await refuseWrite({
    readOnly,
    text,
    sent: `/* mark */ ${text}`,
    functions: async () => {
      lists += 1;
      if (listed instanceof Error) throw listed;
      return listed;
    },
    send: async (request): Promise<Answer> => {
      asked.push(request);
      if (is instanceof Error) throw is;
      return { body: is, bytes: 1 };
    },
  }).then(
    () => undefined,
    (error: unknown) => error as QuestdbError,
  );
  return { refused, asked, lists };
}

describe.each(VERSIONS.map((version) => [version] as const))("the kinds of statements of QuestDB %s", (version) => {
  const kinds = captures(version).filter(({ route }) => route === "validate");
  const outcome = async ({ sql = "", status, text }: (typeof kinds)[number], readOnly: boolean) => {
    const body: unknown = JSON.parse(text);
    return gate(sql, { readOnly, is: status === 200 ? body : refusalOf({ status, text, body }, []) });
  };

  test("a read-only connection runs the reads and the plans, and none of the rest", async () => {
    expect(kinds.length).toBeGreaterThan(90);
    const ran: string[] = [];
    for (const kind of kinds) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      if ((await outcome(kind, true)).refused === undefined) ran.push(kind.sql ?? "");
    }
    expect(ran.filter((sql) => !sql.startsWith("explain "))).toEqual([
      ...["select * from plain", "with a as (select 1) select * from a", "plain", "(select 1)"],
      ...["declare @a := 5 select @a", "show tables", "show columns from plain", "show create table trades"],
      ...["show partitions from trades", "show parameters", "show time zone", "show server_version"],
      "show transaction isolation level",
    ]);
    expect(ran.filter((sql) => sql.startsWith("explain "))).toHaveLength(4);
  });

  test("a connection that may write asks nothing about them", async () => {
    for (const kind of kinds) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      expect(await outcome(kind, false)).toEqual({ refused: undefined, asked: [], lists: 0 });
    }
  });

  test("every function the server lists is on one side, and none on both", () => {
    const { text } = captured(version, "SELECT DISTINCT name FROM functions() LIMIT 5001");
    const listed = (JSON.parse(text) as { dataset: string[][] }).dataset.map(([name = ""]) => name.toLowerCase());
    expect(listed.length).toBeGreaterThan(300);
    expect(listed.filter((name) => READS.has(name) === EFFECTS.includes(name))).toEqual([]);
  });
});

describe("what a text names", () => {
  test.each(EFFECTS.flatMap((name) => [`select ${name}()`, `SELECT 1 /* ${name.toUpperCase()} */`, `x${name}x`]))(
    "a function that acts is refused before the server is asked: %s",
    async (text) => {
      const { refused, asked, lists } = await gate(text);
      expect(refused).toMatchObject({ kind: "refused-before-send" });
      expect(refused?.message).toContain("which acts on the server, and this connection is read-only");
      expect([asked, lists]).toEqual([[], 0]);
    },
  );

  test("a letter the server takes for another is read as that one", async () => {
    expect((await gate("select reload_conf\u0130g()")).refused?.message).toContain("names reload_config,");
    expect((await gate("select flush_query_cache()".replace("k", "\u212a").toUpperCase())).refused).toBeDefined();
    expect((await gate("select \u212ansum(x)", { listed: [...KNOWN, "knsum"] })).refused?.message).toContain("knsum");
  });

  test("a function the server lists and this package does not know is refused, as a whole word in any case", async () => {
    const listed = [...KNOWN, "wipe", "information_schema.renew", "=!=", "tr\u0130m_all"];
    for (const text of [
      "select WIPE ( )",
      "select 1 -- wipe",
      "information_schema . renew()",
      "a =!= b",
      "trim_all()",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      const { refused, asked } = await gate(text, { listed });
      expect(refused?.kind).toBe("refused-before-send");
      expect(refused?.message).toEndWith(
        ", which this package does not know, and this connection is read-only. Nothing was run.",
      );
      expect(asked).toEqual([]);
    }
    expect((await gate("select wiper, a_wipe from t", { listed })).refused).toBeUndefined();
    expect((await gate("select WIPE()", { listed })).refused?.message).toStartWith("This text names wipe,");
  });

  test("nothing runs where the server's functions cannot be read, and a cancel stays one", async () => {
    const { refused, asked } = await gate("select 1", { listed: new QuestdbError("database", "It failed.") });
    expect(refused).toMatchObject({
      kind: "database",
      message:
        "The names of the server's functions could not be read, so nothing runs on this read-only connection. Nothing was run. It failed.",
    });
    expect(asked).toEqual([]);
    expect((await gate("select 1", { listed: new QuestdbError("cancelled", "Stopped.") })).refused?.kind).toBe(
      "cancelled",
    );
    expect((await gate("select 1", { listed: new TypeError("a defect") })).refused).toBeInstanceOf(TypeError);
  });
});

describe("what the server says", () => {
  test("is asked about the text as it will be sent", async () => {
    expect((await gate("select 1")).asked).toEqual([{ route: "validate", sql: "/* mark */ select 1" }]);
  });

  test.each([
    [{ queryType: "SOMETHING NEW" }, "SOMETHING NEW is not a read"],
    [{ queryType: "UNKNOWN" }, "UNKNOWN is not a read"],
    [{ queryType: 7 }, "This statement is not a read"],
    [{ queryType: "<b>" }, "This statement is not a read"],
    [{ queryType: "INSERT", columns: READ.columns }, "INSERT is not a read"],
    [{}, "This statement is not a read"],
    [[], "This statement is not a read"],
    [{ columns: [1] }, "This statement is not a read"],
    [{ queryType: "EMPTY" }, "The editor holds no statement."],
  ])("anything but a read or a plan is refused: %j", async (is, sentence) => {
    const { refused } = await gate("select 1", { is });
    expect(refused).toMatchObject({ kind: "refused-before-send" });
    expect(refused?.message).toStartWith(sentence);
  });

  test("a server without the question runs nothing on a read-only connection", async () => {
    const { refused } = await gate("select 1", { is: new QuestdbError("connection", "None.", { status: 404 }) });
    expect(refused).toMatchObject({ kind: "refused-before-send" });
    expect(refused?.message).toStartWith("This server cannot say what a statement does before it runs");
  });

  test("a failure of the question is the answer", async () => {
    const failure = new QuestdbError("database", "It failed.", { status: 500 });
    expect((await gate("select 1", { is: failure })).refused).toBe(failure);
  });
});

describe("a connection that may write, for a text the server may read in another way", () => {
  const TEXT = "/* it's */ select 1";

  test("runs a read and a plan", async () => {
    expect((await gate(TEXT, { readOnly: false })).refused).toBeUndefined();
    expect((await gate(TEXT, { readOnly: false, is: { queryType: "EXPLAIN" } })).refused).toBeUndefined();
  });

  test("asks about the whole text, however long", async () => {
    const text = `${TEXT} -- ${"x".repeat(1_000_000)}`;
    const { asked } = await gate(text, { readOnly: false });
    expect(asked).toEqual([{ route: "validate", sql: `/* mark */ ${text}` }]);
  });

  test("asks nothing for a $$ inside a value", async () => {
    const { refused, asked } = await gate("insert into t values ('costs $$5')", { readOnly: false });
    expect([refused, asked]).toEqual([undefined, []]);
  });

  test("names the comment where the server answers that the text is empty", async () => {
    for (const readOnly of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
      const { refused } = await gate(TEXT, { readOnly, is: { queryType: "EMPTY" } });
      expect(refused?.message).toStartWith("A comment in this text holds a quote or --");
      expect(refused?.message).toEndWith("than the editor. Take it out. Nothing was run.");
    }
  });

  test("refuses anything else, and names the kind", async () => {
    const { refused, lists } = await gate(TEXT, { readOnly: false, is: { queryType: "DROP" } });
    expect(refused).toMatchObject({
      kind: "refused-before-send",
      message:
        "A comment in this text holds a quote or --, or the text holds $$ outside quotes, which QuestDB reads in another way than the editor, so it would run a statement of the kind DROP that the editor may not show. Take it out. Nothing was run.",
    });
    expect(lists).toBe(0);
    const other = await gate(TEXT, { readOnly: false, is: { queryType: 1 } });
    expect(other.refused?.message).toContain("so it would run a statement that the editor");
    const old = new QuestdbError("connection", "None.", { status: 404 });
    expect((await gate(TEXT, { readOnly: false, is: old })).refused?.message).toEndWith(
      "Take it out. Nothing was run.",
    );
  });
});
