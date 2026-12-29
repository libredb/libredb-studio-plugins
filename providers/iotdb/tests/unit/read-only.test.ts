/** What a read-only connection sends in each model, and everything it does not. */
import { describe, expect, test } from "bun:test";
import type { Dialect } from "../../src/connection-options";
import { refuseWrite } from "../../src/read-only";

const refusal = (text: string, dialect: Dialect, version = "2.0.12"): string | undefined =>
  refuseWrite(text, dialect, version);
const MODELS = ["tree", "table"] as const;

describe("a read of the tree model is sent", () => {
  test.each([
    "select * from root.plant.** where time > 2026-01-01T00:00:00 limit 10 offset 5 align by device",
    "select last temperature from root.plant.**",
    "select last(temperature) from root.plant.**",
    "select count(a), avg(b) from root.x group by ([0, 100), 10ms) having (count(a) > 1) fill(previous)",
    "select count(a) from root.x group by ([0,10),1ms), tags(site)",
    "select count(a) from root.x group by tags(site, line)",
    "select count(a) from root.x group by variation(a, 5)",
    "select count(a) from root.x group by condition(a > 5, keep >= 2)",
    "select count(a) from root.x group by session(1d)",
    "select count(a) from root.x group by count(a, 5)",
    "select a from root.x where t in ('a', 'b') and (a > 1 or not (a < 5)) and t not in ('c')",
    "select a from root.x where (a > 0) and (a between (1) and (5))",
    "select a from root.x where device contains ('x')",
    "select case when (a > 1) then (1) else (2) end from root.x",
    "select case (a) when 1 then 2 end from root.x",
    "select case (a) + 1 when (2) then (3) when (4) then (5) else (6) end from root.x",
    "select case (a) when 1 then 2 end, case (b) when 1 then 2 end from root.x",
    "select case (a) when 1 then 2 end + case (b) when 1 then 2 end from root.x",
    "select case when (a > 1) and b then (case (b) when 1 then 2 end) end from root.x",
    "select a from root.x.* where (a > 1) group by ([0, 10), 1ms) having (count(a) > 1)",
    "show devices root.x.* where device contains 'x'",
    "select not(a) from root.x",
    "select a from root.x where time > now() - 1d",
    "select max_value(a) - min_value(a), sin (a), `sin`(a) from root.x",
    "select top_k(a, 'k'='2'), m4(a, 'timeInterval'='25') from root.x",
    "select a as `into` from root.x",
    "select a from root.x -- insert into",
    "show devices root.** where device contains 'x' limit 5",
    "show timeseries root.** where tags(unit) = 'C'",
    "show timeseries root.** where tags('unit') == C limit 5 offset 1",
    "show timeseries root.** where tags(`unit`) contains 'C' where time > 1",
    "count timeseries root.** where tags(unit) = 'C' group by level = 1",
    "show queries where sin(elapsed_time) > 0",
    "count timeseries root.** group by level=1",
    "list user",
    "explain select a from root.x",
    "explain analyze verbose select a from root.x",
  ])("%s", (text) => {
    expect(refusal(text, "tree")).toBeUndefined();
  });
});

describe("a read of the table model is sent", () => {
  test.each([
    "select * from plant.pumps where time > now() - 1d order by time limit 5",
    "with x as (select 1) select * from x",
    "with x as materialized (select 1) select * from x",
    "from plant.pumps select line limit 1",
    "table plant.pumps",
    "((select line from a limit 1)) union all (select 'x')",
    "select all line from a union all (select 1) except (select 2) intersect (select 3)",
    "select distinct (line) from a",
    "select i from a where exists (select 1 from b) and i > all (select 1) and i = any (select 2) or i = some (table b)",
    "select cast(i as string), extract(year from time), i in (1, 2), if(i > 1, 2, 3), coalesce(a, b), nullif(a, b) from a",
    "select date_bin(1d, time), date_bin_gapfill(1h, time) from a group by 1",
    "select tag, count(*) from a group by grouping sets ((tag), ()), cube (a), rollup (b)",
    "select sum(i) over (order by time rows between 1 preceding and current row), rank() over (partition by a) from a",
    "select * from a join b using (time) left join c on (a.x = c.x)",
    "select * from hop(data => table(a) partition by b, timecol => 'time', slide => 1h, size => 2h)",
    "select case when (a) then (1) else (2) end from a",
    "select * from a asof join b on a.time > b.time",
    'select "a;b", \'insert\' from "drop" /* delete */ -- x',
    "show tables details from plant",
    "desc plant.pumps details",
    "describe plant.pumps",
    "count devices from plant.pumps where (i > 1)",
    "list user",
    "explain select 1",
    "explain analyze verbose (select 1)",
    "explain ((with x as (select 1) select * from x))",
    "explain (format json) select * from a",
    "EXPLAIN (FORMAT GRAPHVIZ) with x as materialized (select 1) select * from x",
    "explain analyze (format text) (select 1)",
    "explain analyze verbose (format json) select * from a",
    "select columns(*) from a",
    "select i from a where i > 2. and (i < 5) or i = 2. or (i > 7)",
    "select columns('^m(.*)') as \"series_$0\" from a limit 5",
    "select min(columns('^h.*')) + max(columns('^t.*')), (columns(*)) from a where columns('^h.*') > 40",
    "select i from a where i in (try_cast('1' as int32), try_cast(try_cast(b as string) as int32)) order by try_cast(c as date)",
    "select * from hop(data => table(a), timecol => 'time', slide => 1h, size => try_cast('2' as int64))",
    "select * from a match_recognize (partition by b order by time measures first(A.time) as c, max(A.d) as e pattern (A+) define A as A.d > 4) as m",
    "select m.x from a MATCH_RECOGNIZE (order by time measures match_number() as x, running rpr_last(c) as d, classifier(U) as e, prev(rpr_first(A.c), 2) as f all rows per match after match skip past last row pattern ((L | H) A) subset U = (L, H), W = (A, L) define A as A.c = 1, L as (L.c < prev(L.c) or next(L.c) in (1, 2))) as m",
    "select * from a match_recognize (pattern (^ permute(A, B) {- C (D | E){2,3}? -} F*? $) define A as true)",
  ])("%s", (text) => {
    expect(refusal(text, "table")).toBeUndefined();
  });
});

const BOTH =
  "ALTER CLEAR CREATE DELETE DROP EXTEND FLUSH GRANT INSERT KILL LOAD MIGRATE RECONSTRUCT REMOVE RENAME REPAIR REVOKE SET START STOP UNLOAD ANALYZE VALUES DEBUG";
const WRITES: Readonly<Record<Dialect, readonly string[]>> = {
  tree: `${BOTH} CALL DEACTIVATE SETTLE UNSET VERIFY WITH FROM TABLE DESC DESCRIBE`.split(" "),
  table: `${BOTH} COMMENT COPY DEALLOCATE EXECUTE PREPARE UPDATE USE`.split(" "),
};

describe.each(MODELS)("a word that starts no read of the %s model is refused", (dialect) => {
  test.each(WRITES[dialect])("%s", (word) => {
    for (const first of [word, word.toLowerCase()]) {
      expect(refusal(`${first} x`, dialect)).toBe(
        `${word} is not a read this package knows, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.`,
      );
      expect(refusal(`/* select */ ${first} x`, dialect)).toStartWith(`${word} is not a read`);
      for (const text of [`(${first} x)`, `((${first} x))`]) expect(refusal(text, dialect)).toContain("is not a read");
      // EXPLAIN has an ANALYZE of its own.
      for (const explain of word === "ANALYZE" ? [] : ["explain", "EXPLAIN ANALYZE", "explain analyze verbose"]) {
        expect(refusal(`${explain} ${first} x`, dialect)).toStartWith(`EXPLAIN ${word} is not a read`);
        expect(refusal(`${explain} (${first} x)`, dialect)).toContain("is not a read");
      }
    }
  });

  test("and so is a list inside brackets or behind EXPLAIN, and a text that starts with no word", () => {
    for (const text of ["(show version)", "explain show version", "(explain select 1)", "explain", "()", "'select'"]) {
      expect(refusal(text, dialect)).toContain("is not a read this package knows");
    }
  });
});

test("a bracket stands in front of a query of the table model alone", () => {
  expect(refusal("(explain select 1)", "table")).toStartWith("EXPLAIN is not a read");
  expect(refusal("(select 1)", "tree")).toStartWith("This text is not a read");
  expect(refusal("explain (select 1)", "tree")).toStartWith("EXPLAIN of this text is not a read");
});

test("INTO is refused wherever it stands in the code of the tree model", () => {
  for (const text of [
    "select a into root.y(a) from root.x",
    "select a from root.x Into root.y(a)",
    "explain select a into root.y(a) from root.x",
    "select a from root.into",
    "select a*1e+5into root.y.abs(a) from root.x",
    "select a > 2020-01-01into root.y.abs(a) from root.x",
    "select a > 2020-01-01T00:00:00.000+08:00INTO aligned root.y.abs(a) from root.x",
  ]) {
    expect(refusal(text, "tree")).toBe(
      "SELECT ... INTO writes, and this connection is read-only. Leave the INTO out to read the rows, and write a node of that name in backticks. Nothing was sent.",
    );
  }
  expect(refusal("insert into root.x(time, a) values (1, 1)", "tree")).toStartWith("INSERT is not a read");
});

describe("a text the gate cannot place is refused", () => {
  test.each<readonly [string, Dialect, string]>([
    ["select 1 ^ 2", "tree", "holds a ^"],
    ["select a\\b", "tree", "holds a \\"],
    ["select ~a", "table", "holds a ~"],
    ["select $$;$$", "table", "holds a $"],
    ["select 1 ^ 2", "table", "holds a ^"],
    ["select {1}", "table", "holds a {"],
    ["select * from x match_recognize (measures a ^ b as c pattern (A ^) define A as true)", "table", "holds a ^"],
    ["select @a", "table", "holds a @"],
    ["select 1\u0001", "table", "holds a \\u0001"],
    ["select 'open", "tree", "holds a '"],
    ["select `open", "tree", "holds a `"],
    ['select "open', "table", 'holds a "'],
    ["select 1 /* open", "tree", "holds a /*"],
    ["\u017felect 1", "table", "a letter outside ASCII"],
    ["select a from \u00fc", "table", "a letter outside ASCII"],
    ["\u3000select 1", "tree", "\u3000SELECT is not a read"],
    ["-- nothing", "tree", "holds no statement"],
  ])("%s in the %s model", (text, dialect, told) => {
    expect(refusal(text, dialect)).toContain(told);
  });
});

describe("a call the gate does not know is refused", () => {
  const FROM = { tree: "root.x", table: "x" };
  test.each(MODELS)("in every place of the %s model", (dialect) => {
    const quote = dialect === "tree" ? "`" : '"';
    for (const text of [
      "select nofunc(1)",
      "select nofunc /* c */ (1)",
      "select nofunc\n(1)",
      `select ${quote}nofunc${quote}(1)`,
      `select ${quote}NoFunc${quote} (1)`,
      `select abs(NoFunc(1)) from ${FROM[dialect]}`,
      `explain select nofunc(1) from ${FROM[dialect]}`,
      `select a from ${FROM[dialect]} where nofunc(a) > 1`,
      "show queries where nofunc(1)",
    ]) {
      expect(refusal(text, dialect)?.toLowerCase()).toContain("this text calls nofunc, which");
    }
  });

  // The server lets a function be named as each of these, and calls it here.
  test.each<readonly [Dialect, string, string]>([
    ["tree", "select and(a) from root.x", "and"],
    ["tree", "select in(a) from root.x", "in"],
    ["tree", "select when(a) from root.x", "when"],
    ["tree", "select a, where(a) from root.x", "where"],
    ["tree", "select a + having(a) from root.x", "having"],
    ["tree", "select a * contains(a) from root.x", "contains"],
    ["tree", "select variation(a) from root.x", "variation"],
    ["tree", "select session(a) from root.x", "session"],
    ["tree", "select tags(a) from root.x", "tags"],
    ["tree", "select a from root.x where tags(a) = '1'", "tags"],
    ["tree", "select timeseries from root.x where tags(a) = '1'", "tags"],
    ["tree", "select by(a) from root.x", "by"],
    ["tree", "select condition(a) from root.x group by ([0,1),1ms)", "condition"],
    ["tree", "select sin(last(a)) from root.x", "last"],
    ["tree", "select date_bin(1d, time) from root.x", "date_bin"],
    ["tree", "select now(a) from root.x", "now"],
    ["tree", "select `not`(a) from root.x", "not"],
    ["tree", "select a from root.x group by variation(tags(a))", "tags"],
    ["tree", "select a, tags(b) from root.x", "tags"],
    ["tree", "select a from root.x order by session(a)", "session"],
    ["tree", "select a from root.x group by variation(a, tags(b))", "tags"],
    ["tree", "select case(a) from root.x", "case"],
    ["tree", "select CASE (a), b from root.x", "CASE"],
    ["tree", "select case(a, b) when 1 then 2 end from root.x", "case"],
    ["tree", "select case case(a) when 1 then 2 end from root.x", "case"],
    ["tree", "select case when b then case (a) when 1 then 2 end from root.x", "case"],
    ["tree", "select case b > case (a) when 1 then 2 end from root.x", "case"],
    ["tree", "select case(a) from root.x order by case b when 1 then 2 end", "case"],
    ["tree", "select case when(a) when 1 then 2 end from root.x", "when"],
    ["tree", "select case b when 2. then then (a) end from root.x", "then"],
    ["tree", "select not(a, b) from root.x", "not"],
    ["tree", "select last(a, b) from root.x", "last"],
    ["tree", "select b.a * fill(a) from root", "fill"],
    ["tree", "select b.* * where(a) from root", "where"],
    ["tree", "select b.a * and(a), b.a * in(a) from root", "and"],
    ["tree", "select from, b.a * fill(a) from root", "fill"],
    ["tree", "select group, tags(a) from root.x", "tags"],
    ["tree", "show queries where tags(a) > 1", "tags"],
    ["tree", "show timeseries root.** where tags(a, b)", "tags"],
    ["tree", "show timeseries root.** where tags(a)", "tags"],
    ["tree", "show timeseries root.** where tags(a) = 1 where tags(b) = 1", "tags"],
    ["tree", "show timeseries root.** where tags(d.*d)", "tags"],
    ["tree", "show timeseries root.** where tags(a.b) = 'c'", "tags"],
    ["tree", "show timeseries root.** where tags(a) > 1", "tags"],
    ["tree", "show timeseries root.** where tags(a) = time", "tags"],
    ["tree", "show timeseries root.** where tags(a) != 'b'", "tags"],
    ["tree", "show timeseries root.** where tags(a) = b.c", "tags"],
    ["tree", "count timeseries root.** where tags(a) = 'b' and time > 1", "tags"],
    ["table", "select row(*) from x", "row"],
    ["table", "select * from row(data => table(x))", "row"],
    ["table", "select all(*) from x", "all"],
    ["table", "select all(distinct a) from x", "all"],
    ["table", "select * from any(table(x), 1)", "any"],
    ["table", "select * from table(some(table(x)))", "some"],
    ["table", "select over(1)", "over"],
    ["table", "select sets(1)", "sets"],
    ["table", "select 1, all(1)", "all"],
    ["table", "select any(1)", "any"],
    ["table", "select materialized(1)", "materialized"],
    ["table", "select * from x match_recognize (pattern (A) define A as materialized(a))", "materialized"],
    ["table", 'select "in"(1)', "in"],
    ["table", 'select "now"()', "now"],
    ["table", "select x.select(1)", "select"],
    ["table", "select try_cast(1)", "try_cast"],
    ["table", "select try_cast((select 1 as a))", "try_cast"],
    ["table", "select * from try_cast(table(x) as date)", "try_cast"],
    ["table", "select * from x, try_cast(x as date)", "try_cast"],
    ["table", "select * from table(try_cast(x as date))", "try_cast"],
    ["table", "select u.try_cast(1 as string)", "try_cast"],
    ["table", "select columns(1)", "columns"],
    ["table", "select 2. from try_cast(table(x) as date)", "try_cast"],
    ["table", "select 2. from columns('a')", "columns"],
    [
      "table",
      "select * from x match_recognize (measures final columns('a') as b pattern (A) define A as true)",
      "columns",
    ],
    ["table", "select columns('a', 1)", "columns"],
    ["table", "select columns('a') over (order by b) from x", "columns"],
    ["table", "select columns(*) ignore nulls over w from x", "columns"],
    ["table", "select columns(x.*)", "columns"],
    ["table", "select u.columns(*)", "columns"],
    ["table", 'select "columns"(*)', "columns"],
    ["table", "select * from columns('a')", "columns"],
    ["table", "select * from x, columns('a')", "columns"],
    ["table", "select * from (columns('a'))", "columns"],
    ["table", "select * from table(columns('a'))", "columns"],
    ["table", "select * from x join y on a = b, columns('a')", "columns"],
    ["table", "select a from x where b in (select 1 from columns('a'))", "columns"],
    ["table", "select 1 from x order by a union all (from columns('a') select 1)", "columns"],
    ["table", "select 1, explain(1)", "explain"],
    ["table", "select analyze(1), verbose(1)", "analyze"],
    ["table", "select count(*) filter (where a > 1) from a", "filter"],
    ["table", "select `a`(1)", "a quoted text"],
    ["tree", "select 'sin'(a) from root.x", "a quoted text"],
    ["table", "select match_recognize(a)", "match_recognize"],
    ["table", "select * from match_recognize(table(a))", "match_recognize"],
    ["table", "select match_recognize(pattern(a), 1)", "match_recognize"],
    ["table", "select pattern(nofunc(1)) define from x", "pattern"],
    ["table", "select prev(a), 1 as b from x", "prev"],
    ["table", "select classifier() as b from x", "classifier"],
    [
      "table",
      "select * from x match_recognize (partition by prev(a) measures b as c pattern (A) define A as true)",
      "prev",
    ],
    ["table", "select * from x match_recognize (order by b, next(a) pattern (A) define A as true)", "next"],
    [
      "table",
      "select * from x match_recognize (measures 1 + (select prev(a) from y) as c pattern (A) define A as true)",
      "prev",
    ],
    ["table", "select * from x match_recognize (measures u.prev(a) as c pattern (A) define A as true)", "prev"],
    ["table", 'select * from x match_recognize (measures "prev"(a) as c pattern (A) define A as true)', "prev"],
    ["table", "select * from x match_recognize (measures nofunc(a) as c pattern (A) define A as true)", "nofunc"],
    [
      "table",
      "select * from x match_recognize (measures pattern(nofunc(a)) as c pattern (A) define A as true)",
      "pattern",
    ],
    ["table", "select * from x match_recognize (pattern (A) define A as nofunc(a))", "nofunc"],
    ["table", "select * from x match_recognize (pattern (A (B)) define A as true) as m where permute(a)", "permute"],
  ])("a word in the place of a name is one: the %s model, %s", (dialect, text, name) => {
    expect(refusal(text, dialect)).toStartWith(`This text calls ${name}, which`);
  });

  test("a name of a later version is a call a server before it may have a function of its own for", () => {
    for (const [dialect, name] of [
      ["tree", "corr"],
      ["table", "rank"],
      ["table", "sha256"],
    ] as const) {
      const text = `select ${name}(1)`;
      for (const version of ["2.0.12", "2.0.13", "2.1.0", "10.0.0"]) {
        expect(refusal(text, dialect, version)).toBeUndefined();
      }
      for (const version of ["1.3.7", "2.0.11", "2.0", "1.99.99"]) {
        expect(refusal(text, dialect, version)).toStartWith(`This text calls ${name}, which`);
      }
      expect(refuseWrite(text, dialect, undefined)).toStartWith(`This text calls ${name}, which`);
    }
  });

  test("a word right behind a number counts as one", () => {
    for (const [dialect, text, name] of [
      ["tree", "select a from root.x where a > 1e+5and in(a)", "in"],
      ["tree", "select a from root.x where time > 2020-01-01or fill(a)", "fill"],
      ["table", "select 1from columns('a')", "columns"],
      ["table", "select 1.5from columns(*)", "columns"],
      ["table", "select 1e5from try_cast(table(a) as b)", "try_cast"],
      ["table", "select 2020-01-01from columns(*)", "columns"],
    ] as const) {
      expect(refusal(text, dialect)).toStartWith(`This text calls ${name}, which`);
    }
  });

  test("a form of a later version is a call as well where the server may not have it", () => {
    for (const [text, name] of [
      ["select columns(*) from a", "columns"],
      ["select try_cast(a as date) from a", "try_cast"],
      ["select * from a match_recognize (pattern (b) define b as true)", "match_recognize"],
    ] as const) {
      expect(refusal(text, "table", "2.0.11")).toStartWith(`This text calls ${name}, which`);
    }
  });

  test.each<readonly [Dialect, string, string, string]>([
    [
      "tree",
      "select nofunc(a) from root.x",
      "Turn off Read-only in its settings to run it.",
      "select sin(a) from root.x",
    ],
    [
      "tree",
      "select a from root.x where a.* in (1)",
      "Put the path in front of IN in parentheses, such as (a.*) IN (1).",
      "select a from root.x where (a.*) in (1)",
    ],
    [
      "tree",
      "select a from root.x where a.* contains (1)",
      "Put the path in front of CONTAINS in parentheses, such as (a.*) CONTAINS (1).",
      "select a from root.x where (a.*) contains (1)",
    ],
    [
      "tree",
      "select case when b then case (a) when 1 then 2 end end from root.x",
      "Put a CASE that stands inside another one in parentheses.",
      "select case when b then (case (a) when 1 then 2 end) end from root.x",
    ],
    [
      "tree",
      "show timeseries where tags(a) > 1",
      "TAGS filters a list of series alone, as TAGS(key) = 'value' or TAGS(key) CONTAINS 'text', with nothing beside it.",
      "show timeseries where tags(a) = '1'",
    ],
    ["table", "select all (a) from x", "Leave the parentheses out behind SELECT ALL.", "select all a from x"],
    ["table", "select row(a, b) from x", "Write (a, b) in the place of ROW(a, b).", "select (a, b) from x"],
  ])("a form that stays refused says what to write: the %s model, %s", (dialect, text, told, instead) => {
    expect(refusal(text, dialect)).toEndWith(`and this connection is read-only. ${told} Nothing was sent.`);
    expect(refusal(instead, dialect)).toBeUndefined();
  });

  test("a prepared statement behind EXPLAIN is refused, and the sentence says what to explain", () => {
    for (const text of ["explain execute a using 1", "explain analyze (format json) execute immediate 'select 1'"]) {
      expect(refusal(text, "table")).toBe(
        "EXPLAIN EXECUTE is not a read this package knows, and this connection is read-only: write the SELECT itself behind EXPLAIN. Nothing was sent.",
      );
    }
  });

  test("a long or a hidden name is shown so that it is seen", () => {
    expect(refusal(`select ${"x".repeat(200)}(1)`, "table")).toStartWith(`This text calls ${"x".repeat(80)}..., which`);
    expect(refusal("select `a\u202eb`(1)", "tree")).toContain("calls a\\u202eb, which");
  });
});

test.each([
  "(",
  "'a'",
  "a(",
  "/**/",
  "`a`",
  '"a"',
  "a.",
  "not ",
  "[",
  "*",
  "group by ",
  "case (a) when 1 then 2 end + ",
  "columns(*), ",
  "try_cast((a) as date), ",
  "match_recognize (measures prev(a) as b pattern (",
  "1",
  "1_1.",
  "2020-01-01 ",
  "1:1:1 ",
])("64 KiB of %j take no time that grows with the square of their length", (part) => {
  const text = `select ${part.repeat(Math.floor(65_536 / part.length))}`;
  for (const dialect of MODELS) {
    const started = performance.now();
    refusal(text, dialect);
    expect(performance.now() - started).toBeLessThan(250);
  }
});
