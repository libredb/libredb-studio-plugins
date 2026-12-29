/** What a read-only connection sends, and everything it does not. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { refuseWrite } from "../../src/read-only";
import { namesOf } from "../../src/functions";

const refusal = (text: string, version = "3.4.4.2"): string | undefined => refuseWrite(true, text, version);

describe("a read is sent", () => {
  test.each([
    "select count(*), avg(voltage) from power.meters where ts > now() - 30d and voltage in (1,2,220) partition by tbname interval(1m) sliding(30s) fill(prev)",
    "SELECT _wstart, count(*) from power.meters partition by tbname session(ts, 10m)",
    "select _wstart from t state_window(voltage)",
    "select _wstart from t event_window start with voltage > 1 end with voltage < 9",
    "select _wstart from t count_window(2)",
    "select interp(voltage) from t range('2024-01-01','2024-01-02') every(1h) fill(linear)",
    "select cast(voltage as varchar(10)), cast(1 as decimal(10,2)) from t",
    "select case when (voltage > 1) then (1) else (2) end from t",
    "select last_row(*), last(ts) from t",
    "select info->'a' from t where info contains 'a'",
    "select * from a left asof join b on (a.ts = b.ts) jlimit 1",
    "(select 1) union (select 2)",
    "((select 1)) union all (select 2)",
    "select if(1=1, 2, 3), coalesce(null, 1), nvl(null, 2), nullif(1,2), isnull(1)",
    "select row_number() over (partition by voltage order by ts) from t",
    "select 1 where 1 = any (select 1) or 1 = some (select 1)",
    "select 1 where exists (select 1) and not (1 = 2)",
    "desc power.meters",
    "DESCRIBE power.meters",
    "show variables like 'q%'",
    "show create table power.meters",
    "explain select 1",
    "explain analyze verbose true ratio 0.5 select * from t",
    "explain (select 1)",
    "explain analyze ((select 1) union (select 2))",
    "select /*+ batch_scan() */ 1 -- insert into t",
    "select 'insert into t'; -- done",
    "select 1 & 2 | 3, a != b, c <> d, e % 2, -1 + 2 / 3",
    "select _wstart from t state_window(v) extend(1) zeroth_state(2) true_for(3s, start(count 1), end(count 1))",
    "select _wstart from t event_window start with (v > 1) end with (v < 9)",
    "select _wstart, count(*) from t external_window((select _wstart, _wend from t interval(1m)) w)",
    "select a.ts from a left window join b window_time(a.ts, b.ts) window_offset(-1s, 1s)",
    "select tags (location) from t where note match ('x') or note regexp ('y')",
    "select trim(leading ('x') from 'xabc')",
    "select hour(ts), date_format(ts, '%Y'), extract(year from ts), current_timestamp(3) from t",
  ])("%s", (text) => {
    expect(refusal(text)).toBeUndefined();
  });
});

const WRITES = [
  ..."ALTER ANALYZE ASSIGN BALANCE COMPACT CREATE DELETE DRAIN DROP FLUSH GRANT INSERT KILL MERGE PAUSE REBALANCE".split(
    " ",
  ),
  ..."RECALCULATE REDISTRIBUTE RELOAD RESET RESTORE RESUME REVOKE ROLLUP SCAN SET SPLIT SSMIGRATE START STOP".split(
    " ",
  ),
  ..."SYNCDB TRIM UNLOCK UPDATE USE WITH VALUES CALL EXEC BEGIN COMMIT".split(" "),
];

describe("a word that starts no read is refused", () => {
  test.each(WRITES)("%s", (word) => {
    const explains = [
      "explain",
      "EXPLAIN ANALYZE",
      "explain analyze verbose true ratio 0.5",
      "explain ratio 1",
      "explain (",
    ];
    for (const first of [word, word.toLowerCase()]) {
      expect(refusal(`${first} x`)).toBe(
        `${word} is not a read this package knows, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.`,
      );
      expect(refusal(`(${first} x)`)).toStartWith(`${word} is not a read`);
      expect(refusal(`((${first} x))`)).toStartWith(`${word} is not a read`);
      expect(refusal(`/* select */ ${first} x`)).toStartWith(`${word} is not a read`);
      // EXPLAIN has an ANALYZE of its own.
      for (const explain of word === "ANALYZE" ? [] : explains) {
        expect(refusal(`${explain} ${first} x`)).toStartWith(`EXPLAIN ${word} is not a read`);
      }
    }
  });

  test("a word of the server that only shows is none inside brackets or behind EXPLAIN", () => {
    for (const text of ["(show tables)", "explain show tables", "(explain select 1)", "explain", "()", "'select'"]) {
      expect(refusal(text)).toContain("is not a read this package knows");
    }
  });
});

describe("a text the gate cannot place is refused", () => {
  test.each([
    ["select 1 $$;$$", "holds a $"],
    ["select 1 [;] insert", "holds a ["],
    ["select 1 # x", "holds a #"],
    ["select @a", "holds a @"],
    ["select {a}", "holds a {"],
    ["select a\\b", "holds a \\"],
    ["select ?", "holds a ?"],
    ["select ^1", "holds a ^"],
    ["select 1\u0001", "holds a \\u0001"],
    ["select 'open", "holds a '"],
    ["select `open", "holds a `"],
    ["select 1 /* open", "holds a /*"],
    ["\u3000select 1", "\u3000SELECT is not a read"],
    ["-- nothing", "holds no statement"],
  ])("%s", (text, told) => {
    expect(refusal(text)).toContain(told);
  });
});

describe("a call the gate does not know is refused", () => {
  test.each([
    "select nofunc(1)",
    "select `nofunc`(1)",
    "select `NOFUNC` (1)",
    "select nofunc /* c */ (1)",
    "select nofunc\n(1)",
    "select * from (select NoFunc(1))",
    "explain select nofunc(1)",
    "explain (select nofunc(1))",
    "show nofunc(1)",
    "select 1 union select nofunc(1)",
  ])("%s", (text) => {
    expect(refusal(text)?.toLowerCase()).toContain("this text calls nofunc, which");
  });

  test("a word of the grammar in the place of a name is one, and so is any name in backticks", () => {
    for (const [text, name] of [
      ["select `abs`(1)", "abs"],
      ["select `COUNT`(*)", "COUNT"],
      ["select over(1)", "over"],
      ["select any(1)", "any"],
      ["select some(1, 2)", "some"],
      ["select `in`(1)", "in"],
      ["select `over`(1)", "over"],
      ["select rows(1)", "rows"],
    ] as const) {
      expect(refusal(text)).toStartWith(`This text calls ${name}, which`);
    }
  });

  test("a name of a later version is a call a server before it may have a function of its own for", () => {
    for (const [name, since, before] of [
      ["sha1", "3.4.0.0", "3.3.8.8"],
      ["rank", "3.4.3.9", "3.4.0.0"],
      ["hour", "3.4.4.2", "3.4.3.9"],
      ["surround", "3.4.4.2", "3.3.8.8"],
      ["external_window", "3.4.4.2", "3.3.8.8"],
    ] as const) {
      const text = `select ${name}(1)`;
      for (const version of [since, "3.4.10.0", "3.5.0", "10.0.0.0"]) expect(refusal(text, version)).toBeUndefined();
      for (const version of [before, "3.3", "2.9.9.9"]) {
        expect(refusal(text, version)).toStartWith(`This text calls ${name}, which`);
      }
      expect(refuseWrite(true, text, undefined)).toStartWith(`This text calls ${name}, which`);
    }
  });

  test("a long or a hidden name is shown so that it is seen", () => {
    expect(refusal(`select ${"x".repeat(200)}(1)`)).toStartWith(`This text calls ${"x".repeat(80)}..., which`);
    expect(refusal("select a\u202eb(1)")).toContain("calls a\\u202eb, which");
  });

  test("every function of the servers that is no read is refused, whatever its case", () => {
    for (const version of ["3.3.8.8", "3.4.0.0", "3.4.3.9", "3.4.4.2"]) {
      const file = join(import.meta.dir, "..", "fixtures", "functions", `${version}.txt`);
      for (const name of readFileSync(file, "utf8").trim().split("\n")) {
        expect(refusal(`select \`${name}\`(1)`, version)).toStartWith("This text calls ");
        for (const written of [name, name.toUpperCase()]) {
          expect([written, refusal(`select ${written}(1)`, version) === undefined]).toEqual([
            written,
            namesOf(version).reads.has(name),
          ]);
        }
      }
    }
  });
});

test("a connection that writes is asked nothing", () => {
  expect(refuseWrite(false, "drop database power", "3.4.4.2")).toBeUndefined();
});

test.each(["(", "'a'", "a(", "/**/", "é", "`a`", "a."])("4 MiB of %s take less than two seconds", (part) => {
  const text = `select ${part.repeat(Math.floor(4_194_000 / Buffer.byteLength(part)))}`;
  const started = performance.now();
  refusal(text);
  expect(performance.now() - started).toBeLessThan(2_000);
});
