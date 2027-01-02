/**
 * The reader of who sent a statement, `readStatementSender`: which comment of a statement names its sender, what it
 * says of them, and the statement that is left without it, under a grammar whose block comments nest and under one
 * whose block comments are flat.
 *
 * The texts of "each writer's text gives its sender" are the forms the named libraries sent to a server on 2027-01-02,
 * with the applications, the tables, the trace numbers and the build numbers replaced by made-up ones of the same form.
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SQL_GRAMMAR,
  readStatementSender,
  type SqlSpanGrammar,
  STATEMENT_SENDER_MAX,
} from "@libredb/provider-sdk/sql";

const NESTING: SqlSpanGrammar = { ...DEFAULT_SQL_GRAMMAR, hash: "code", blockComment: "nesting" };
const FLAT: SqlSpanGrammar = { ...DEFAULT_SQL_GRAMMAR, hash: "comment", blockComment: "flat" };
const BOTH = [NESTING, FLAT] as const;

/** A comment that names a shop, the one most cases are about. */
const SHOP = "/*application='shop'*/";
const TRACE = "traceparent='00-0123456789abcdef0123456789abcdef-0123456789abcdef-01'";

/** What was read, as one line to compare: the name, the part and the statement, `-` for a name or part not given. */
function read(text: string, grammar: SqlSpanGrammar): readonly [string, string, string] | readonly ["none", string] {
  const { statement, sender } = readStatementSender(text, grammar);
  return sender === undefined ? ["none", statement] : [sender.name ?? "-", sender.part ?? "-", statement];
}

/** The tags of the sender `text` names, key by key. */
function tagsOf(text: string, grammar: SqlSpanGrammar = NESTING): readonly (readonly [string, string])[] | undefined {
  return readStatementSender(text, grammar).sender?.tags.map(({ key, value }) => [key, value]);
}

describe("the sender of a statement", () => {
  test("a quoted comment at the end names the application and its route, and leaves the statement", () => {
    for (const grammar of BOTH)
      expect(
        readStatementSender("select * from orders /*application='shop',route='%2Forders%2F%3Aid'*/", grammar),
      ).toEqual({
        statement: "select * from orders",
        sender: {
          name: "shop",
          part: "/orders/:id",
          tags: [
            { key: "application", value: "shop" },
            { key: "route", value: "/orders/:id" },
          ],
        },
      });
  });

  const DBT =
    '/* {"app": "dbt", "dbt_version": "1.12.0", "profile_name": "shop", "target_name": "prod", "node_id": "model.shop_reports.daily_orders"} */';
  const DJANGO = `/*app_name='shop',controller='shop%3Ashow',framework='django%3A6.1.4',route='orders/%3Cint%3Aid%3E/',${TRACE}*/`;
  const DRIVER = `/*db_driver='psycopg%3A3.3.11',dbapi_level='2.0',dbapi_threadsafety=2,driver_paramstyle='pyformat',${TRACE}*/`;
  const TOOLBOX = `db.system.name='postgres',server='genai-toolbox%2F1.21.0%2Bbinary.linux.amd64.0a1b2c3',tool.name='read_order',${TRACE}`;
  const TOOLBOX_SERVER = "genai-toolbox/1.21.0+binary.linux.amd64.0a1b2c3";

  test.each<[string, string, readonly [string, string, string], number]>([
    [
      "dbt",
      `${DBT}\n\n  create  table "shop"."reports"."daily_orders" as ( select count(*) as n from orders );\n`,
      [
        "dbt",
        "model.shop_reports.daily_orders",
        'create  table "shop"."reports"."daily_orders" as ( select count(*) as n from orders );',
      ],
      5,
    ],
    [
      "MySQL Connector/J",
      "/* ApplicationName=Warehouse Desk 2026.2 */ SELECT * FROM orders WHERE id = 1",
      ["Warehouse Desk 2026.2", "-", "SELECT * FROM orders WHERE id = 1"],
      1,
    ],
    [
      "Rails",
      "SELECT * FROM orders LIMIT 1 /*action='show',application='WarehouseShop',controller='orders'*/",
      ["WarehouseShop", "orders#show", "SELECT * FROM orders LIMIT 1"],
      3,
    ],
    [
      "Rails, in a job",
      "SELECT * FROM orders /*action='show',application='WarehouseShop',controller='orders',job='NightlyReportJob'*/",
      ["WarehouseShop", "NightlyReportJob", "SELECT * FROM orders"],
      4,
    ],
    [
      "Rails, in front",
      "/*action='show',application='WarehouseShop',controller='orders'*/ SELECT * FROM orders",
      ["WarehouseShop", "orders#show", "SELECT * FROM orders"],
      3,
    ],
    [
      "Rails with defaults below 7.1",
      "SELECT * FROM orders /*action:show,application:WarehouseShop,controller:orders*/",
      ["WarehouseShop", "orders#show", "SELECT * FROM orders"],
      3,
    ],
    [
      "Drizzle",
      "select id from orders where id = 1 /*action='show',application='shop',route='%2Forders%2F%3Aid'*/",
      ["shop", "/orders/:id", "select id from orders where id = 1"],
      3,
    ],
    [
      "Prisma",
      "SELECT id FROM orders WHERE id = 1 OFFSET 0 /*application='shop',route='%2Forders%2F%3Aid'*/",
      ["shop", "/orders/:id", "SELECT id FROM orders WHERE id = 1 OFFSET 0"],
      2,
    ],
    [
      "Django with OpenTelemetry",
      `SELECT id FROM orders ${DJANGO}`,
      ["-", "orders/<int:id>/", "SELECT id FROM orders"],
      5,
    ],
    [
      "Django and its driver, each with a comment",
      `SELECT id FROM orders ${DJANGO} ${DRIVER}`,
      ["-", "orders/<int:id>/", `SELECT id FROM orders ${DRIVER}`],
      5,
    ],
    [
      "MCP Toolbox",
      `/*${TOOLBOX}*/ SELECT * FROM orders WHERE id = 1`,
      [TOOLBOX_SERVER, "read_order", "SELECT * FROM orders WHERE id = 1"],
      4,
    ],
    [
      "MCP Toolbox, the client naming its agent",
      `/*client='support-desk',client.agent.id='support-agent',client.model='demo-model',client.user.id='user-7',${TOOLBOX}*/ SELECT * FROM orders WHERE id = 1`,
      ["support-agent", "read_order", "SELECT * FROM orders WHERE id = 1"],
      8,
    ],
  ])("each writer's text gives its sender: %s", (_writer, text, expected, tags) => {
    for (const grammar of BOTH) {
      expect(read(text, grammar)).toEqual(expected);
      expect(tagsOf(text, grammar)).toHaveLength(tags);
    }
  });

  test("a sender's name and part are the first of their keys, whatever the case and the order they are written in", () => {
    const names = ["client.agent.id", "client", "application", "applicationname", "app"];
    const parts = ["tool.name", "job", "route", "controller", "node_id"];
    const comment = (keys: readonly string[]) => `select 1 /*${keys.map((key) => `${key}='of ${key}'`).join(",")}*/`;
    for (const keys of [names, parts])
      for (let first = 0; first < keys.length; first++) {
        const left = keys.slice(first);
        for (const order of [left, left.toReversed()]) {
          const { sender } = readStatementSender(comment(order), NESTING);
          expect(keys === names ? sender?.name : sender?.part).toBe(`of ${keys[first]}`);
        }
      }
    expect(read("select 1 /*APPLICATION='shop',Route='%2Fa'*/", NESTING)).toEqual(["shop", "/a", "select 1"]);
    expect(tagsOf("select 1 /*APPLICATION='shop',Route='%2Fa'*/")).toEqual([
      ["APPLICATION", "shop"],
      ["Route", "/a"],
    ]);
    // An action alone is no part, and a server names a sender only beside a tool.
    expect(read("select 1 /*application='shop',action='show'*/", NESTING)).toEqual(["shop", "-", "select 1"]);
    expect(read("select 1 /*controller='orders'*/", NESTING)).toEqual(["-", "orders", "select 1"]);
    expect(read("select 1 /*server='gateway',route='%2Fa'*/", NESTING)).toEqual(["-", "/a", "select 1"]);
    expect(read("select 1 /*server='gateway',tool.name='t'*/", NESTING)).toEqual(["gateway", "t", "select 1"]);
    expect(read("select 1 /*server='gateway',app='shop',tool.name='t'*/", NESTING)).toEqual(["shop", "t", "select 1"]);
  });

  test("the comment stands in front or at the end, beside semicolons, line comments and other comments", () => {
    for (const grammar of BOTH) {
      expect(read(`select 1 ${SHOP};`, grammar)).toEqual(["shop", "-", "select 1;"]);
      expect(read(`select 1; ${SHOP}\n`, grammar)).toEqual(["shop", "-", "select 1;"]);
      expect(read(`select 1${SHOP}`, grammar)).toEqual(["shop", "-", "select 1"]);
      expect(read(`${SHOP}select 1`, grammar)).toEqual(["shop", "-", "select 1"]);
      expect(read(`${SHOP} delete from t; insert into t select 1`, grammar)).toEqual([
        "shop",
        "-",
        "delete from t; insert into t select 1",
      ]);
      expect(read(`/* by hand */ ${SHOP} select 1`, grammar)).toEqual(["shop", "-", "/* by hand */ select 1"]);
      expect(read(`select 1 ${SHOP} /* by hand */ -- and a note`, grammar)).toEqual([
        "shop",
        "-",
        "select 1 /* by hand */ -- and a note",
      ]);
      expect(read(`select '--' ${SHOP}`, grammar)).toEqual(["shop", "-", "select '--'"]);
    }
    expect(read(`select '#12' ${SHOP}`, FLAT)).toEqual(["shop", "-", "select '#12'"]);
  });

  test("what stands behind a line comment stays on its own line once the sender's comment is gone", () => {
    for (const grammar of BOTH) {
      expect(read(`-- nightly\n${SHOP} select 1`, grammar)).toEqual(["shop", "-", "-- nightly\n select 1"]);
      expect(read(`select 1 -- nightly\n  ${SHOP};`, grammar)).toEqual(["shop", "-", "select 1 -- nightly\n;"]);
    }
  });

  test.each<[string, string, readonly SqlSpanGrammar[]]>([
    ["names nobody", `select 1 /*db_driver='psycopg',db_framework='sqlalchemy%3A2.1.10',${TRACE}*/`, BOTH],
    ["is a remark", "select 1 /* todo: make it faster */", BOTH],
    ["is a remark of one word", "select 1 /*nightly*/", BOTH],
    ["has pairs without quotes and no application", "select 1 /*page=2*/", BOTH],
    ["has a route without quotes and no application", "select 1 /*route:orders,action:show*/", BOTH],
    ["has routes without quotes and no application", "select 1 /*route=orders,action=show*/", BOTH],
    ["is a hint", "select /*+ SeqScan(t) */ 1", BOTH],
    ["is a hint in front", "/*+ application='shop' */ select 1", BOTH],
    ["is a version comment", "/*!50000 application='shop' */ select 1", BOTH],
    ["is a version comment of a relative", "/*M!100100 application='shop' */ select 1", BOTH],
    ["stands in a line comment", `select 1 -- ${SHOP}`, BOTH],
    ["stands in a hash comment", `select 1 # ${SHOP}`, [FLAT]],
    ["stands in a string", "select 'x /*application=''shop''*/'", BOTH],
    ["stands in a quoted name", `select "x ${SHOP}"`, BOTH],
    ["stands in an outer comment", "select 1 /* outer /*application='x'*/ */", [NESTING]],
    ["opens a second time", "select 1 /* outer /*application='x'*/", [FLAT]],
    ["says every key with an empty value", "select 1 /*application=''*/", BOTH],
    ["says one key twice", "select 1 /*application='a',application='b'*/", BOTH],
    ["says one key twice in two cases", "select 1 /*application='a',Application='b'*/", BOTH],
    ["says one key twice in JSON", 'select 1 /* {"app": "a", "app": "b"} */', BOTH],
    ["says one key twice in JSON, once escaped", 'select 1 /* {"app": "a", "\\u0061pp": "b"} */', BOTH],
    ["is a JSON list", 'select 1 /* ["app"] */', BOTH],
    ["is JSON that names nobody", 'select 1 /* {"a": 1} */', BOTH],
    ["is JSON that does not end", 'select 1 /* {"app": "shop" */', BOTH],
    ["is JSON with a key of blanks", 'select 1 /* {"app": "shop", "run by": "x"} */', BOTH],
    ["is JSON with words behind it", 'select 1 /* {"app": "shop"} and more */', BOTH],
    ["has a piece of no form", "select 1 /*application='shop',and more*/", BOTH],
    ["has words behind a quoted value", "select 1 /*application='shop' and more*/", BOTH],
    ["ends with a comma", "select 1 /*application='shop',*/", BOTH],
    ["has a quote that does not close", "select 1 /*application='shop,route='x*/", BOTH],
    ["has a value in double quotes", 'select 1 /*application="shop"*/', BOTH],
    ["has a value in double quotes beside a quoted one", `select 1 /*application='shop',page="2"*/`, BOTH],
    ["has a key that begins with a digit", "select 1 /*application='shop',1a='x'*/", BOTH],
  ])("a comment that is no mark stays in the statement: it %s", (_what, text, grammars) => {
    for (const grammar of grammars) expect(readStatementSender(text, grammar)).toEqual({ statement: text });
  });

  test.each([
    ["in front and at the end", `/* ApplicationName=Desk */ select 1 ${SHOP}`],
    ["beside each other", `select 1 ${SHOP} /*application='other'*/`],
    ["behind two statements", `select 1 ${SHOP}; select 2 /*application='other'*/`],
    ["between words and at the end", `select ${SHOP} 1 /*application='other'*/`],
    ["twice the same", `${SHOP} select 1 ${SHOP}`],
  ])("two comments that name a sender name none: %s", (_where, text) => {
    for (const grammar of BOTH) expect(readStatementSender(text, grammar)).toEqual({ statement: text });
  });

  test.each([
    ["between two words", `select ${SHOP} 1`],
    ["between two statements", `select 1 ${SHOP}; select 2`],
    ["between a word and a string", `select ${SHOP} 'x'`],
    ["between a word and a quoted name", `select ${SHOP} "x"`],
  ])("a comment between code names none: %s", (_where, text) => {
    for (const grammar of BOTH) expect(readStatementSender(text, grammar)).toEqual({ statement: text });
  });

  test("what a server cut names none, and a comment in front of it still does", () => {
    for (const grammar of BOTH) {
      for (const text of [
        "select 1 /*application='sh",
        "select 1 /*application='shop'*",
        `select 1 ${SHOP} 'an open string`,
        `select 1 ${SHOP} /* an open comment`,
        "<insufficient privilege>",
        "",
      ])
        expect(readStatementSender(text, grammar)).toEqual({ statement: text });
      expect(read(`${SHOP} select 'an open string`, grammar)).toEqual(["shop", "-", "select 'an open string"]);
      // A backslash before the quote: whether the string ends there is the server's setting, so nothing behind it counts.
      const open = `select 'it\\'s' ${SHOP}`;
      expect(readStatementSender(open, grammar)).toEqual({ statement: open });
    }
  });

  test("a text that is the comment alone has no statement to name a sender of", () => {
    for (const grammar of BOTH)
      for (const text of [SHOP, ` ${SHOP}\n`]) expect(readStatementSender(text, grammar)).toEqual({ statement: text });
  });

  test("a value is decoded, cleaned and cut", () => {
    const value = (written: string) =>
      readStatementSender(`select 1 /*application='${written}'*/`, NESTING).sender?.name;
    expect(value("orders/%3Cint%3E/%C3%A9")).toBe("orders/<int>/\u00E9");
    expect(value("two%0Alines%09and a tab")).toBe("two lines and a tab");
    // A doubled sign is read as one, and one that encodes nothing, or no text, stays as written.
    expect(value("orders/%%3Cint%%3E/")).toBe("orders/<int>/");
    expect(value("100%")).toBe("100%");
    expect(value("100%%")).toBe("100%%");
    expect(value("%zz%2Fa")).toBe("%zz%2Fa");
    expect(value("%zz%%2Fa")).toBe("%zz%%2Fa");
    expect(value("%ff%fe")).toBe("%ff%fe");
    // A backslash keeps the sign behind it.
    expect(value("O\\'Hara, \\\\ 7")).toBe("O'Hara, \\ 7");
    // White space is one space, and what changes how a line is shown goes.
    expect(value("  a \n\t b  ")).toBe("a b");
    expect(value("a\u0007\u202Ecod\u200B.exe\u202C\uD800")).toBe("acod.exe");
    expect(value("a \u0007 b")).toBe("a b");
    expect(value("%0A%E2%80%AEa")).toBe("a");
    expect(value("a\\\n b")).toBe("a b");
    // Signs nobody can see go as well, and a name of nothing else is none.
    for (const unseen of ["\u034F", "\u115F", "\u1160", "\u2800", "\u3164", "\uFE0F", "\uFFA0"]) {
      expect(value(`a${unseen}b`)).toBe("ab");
      expect(value(encodeURIComponent(unseen))).toBeUndefined();
    }
    // An empty value is no tag.
    expect(tagsOf("select 1 /*application='',route='/x',job='\u0007 '*/")).toEqual([["route", "/x"]]);
    expect(read("select 1 /*application='',app='shop'*/", NESTING)).toEqual(["shop", "-", "select 1"]);
    expect(read("select 1 /*app='shop',controller='',action='show'*/", NESTING)).toEqual(["shop", "-", "select 1"]);
    // A key may hold a hyphen.
    expect(tagsOf("select 1 /*app='shop',page-size='20'*/")).toEqual([
      ["app", "shop"],
      ["page-size", "20"],
    ]);
    // A long one is cut with its mark, in whole letters.
    expect(value("a".repeat(128))).toBe("a".repeat(128));
    expect(value("a".repeat(400))).toBe(`${"a".repeat(125)}...`);
    expect(value(`${"a".repeat(124)} ${"b".repeat(9)}`)).toBe(`${"a".repeat(124)}...`);
    expect(value(`${"a".repeat(124)}\u{1F600}${"b".repeat(9)}`)).toBe(`${"a".repeat(124)}...`);
    expect(value(`${"a".repeat(123)}\u{1F600}${"b".repeat(9)}`)).toBe(`${"a".repeat(123)}\u{1F600}...`);
    const joined = readStatementSender(
      `select 1 /*controller='${"c".repeat(100)}',action='${"d".repeat(100)}'*/`,
      NESTING,
    ).sender?.part;
    expect(joined).toBe(`${"c".repeat(100)}#${"d".repeat(24)}...`);
  });

  test("a plus sign is a blank in a comment that encodes its signs, and itself in any other", () => {
    const names = (comment: string) => tagsOf(`select 1 /*${comment}*/`)?.map(([, value]) => value);
    expect(names("client.agent.id='Order+Helper+C%2B%2B',server='gateway%2F1.0',tool.name='read+order'")).toEqual([
      "Order Helper C++",
      "gateway/1.0",
      "read order",
    ]);
    expect(names("application='C++ shop',route='a+b'")).toEqual(["C++ shop", "a+b"]);
  });

  test("a value without quotes is taken as written, and a JSON value that is no string as its JSON text", () => {
    expect(tagsOf("select 1 /*application='shop' , level = 2,empty=,rate=%2F*/")).toEqual([
      ["application", "shop"],
      ["level", "2"],
      ["rate", "%2F"],
    ]);
    expect(tagsOf("select 1 /* ApplicationName = Warehouse Desk: 2 , page:a=b */")).toEqual([
      ["ApplicationName", "Warehouse Desk: 2"],
      ["page", "a=b"],
    ]);
    expect(
      tagsOf(
        'select 1 /* {"app": "a \\"b\\", {c}", "run": 12345678901234567890, "on": true, "no": null, "in": {"x": [1, "]"]}, "e": ""} */',
      ),
    ).toEqual([
      ["app", 'a "b", {c}'],
      ["run", "12345678901234567890"],
      ["on", "true"],
      ["no", "null"],
      ["in", '{"x": [1, "]"]}'],
    ]);
  });

  test("a comment past a bound is no mark, and one at the bound is", () => {
    const max = STATEMENT_SENDER_MAX;
    expect(max).toEqual({ comments: 64, comment: 4096, tags: 32, key: 64, text: 128, statement: 500 });
    expect(Object.isFrozen(max)).toBe(true);
    const named = (text: string) => readStatementSender(text, NESTING).sender !== undefined;
    const pairs = (count: number, quote: string) =>
      `select 1 /*application=${quote}a${quote}${Array.from({ length: count - 1 }, (_, at) => `,k${at}=${quote}v${quote}`).join("")}*/`;
    for (const quote of ["'", ""]) {
      expect(named(pairs(max.tags, quote))).toBe(true);
      expect(named(pairs(max.tags + 1, quote))).toBe(false);
      expect(named(pairs(300, quote))).toBe(false);
      const key = (length: number) =>
        named(`select 1 /*application=${quote}a${quote},${"k".repeat(length)}=${quote}v${quote}*/`);
      expect([key(max.key), key(max.key + 1)]).toEqual([true, false]);
    }
    const among = (count: number) => named(`${"/* a */ ".repeat(count - 1)}select 1 ${SHOP}`);
    expect([among(max.comments), among(max.comments + 1)]).toEqual([true, false]);
    const json = (count: number) =>
      `select 1 /*${JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, at) => [at === 0 ? "app" : `k${at}`, "v"])))}*/`;
    expect([named(json(max.tags)), named(json(max.tags + 1))]).toEqual([true, false]);
    const long = (length: number) =>
      named(`select 1 /*application='${"a".repeat(length - "application=''".length)}'*/`);
    expect([long(max.comment), long(max.comment + 1)]).toEqual([true, false]);
  });

  test("the statement keeps at most 500 characters and no half of a pair", () => {
    const most = STATEMENT_SENDER_MAX.statement;
    const long = `select '${"x".repeat(3000)}'`;
    expect(readStatementSender(long, NESTING)).toEqual({ statement: long.slice(0, most) });
    expect(read(`${long} ${SHOP}`, NESTING)).toEqual(["shop", "-", long.slice(0, most)]);
    const paired = `select '${"x".repeat(most - 9)}\u{1F600}'`;
    expect(readStatementSender(paired, NESTING)).toEqual({ statement: paired.slice(0, most - 1) });
    expect(readStatementSender(`${paired} ${SHOP}`, NESTING).statement).toBe(paired.slice(0, most - 1));
    const whole = `select '${"x".repeat(most - 10)}\u{1F600}'`;
    expect(readStatementSender(whole, NESTING)).toEqual({ statement: whole.slice(0, most) });
  });
});
