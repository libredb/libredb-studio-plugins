/**
 * What an agent's read may call on SQL Server: the names its text calls, read as T-SQL's own lexer reads them, and
 * which of the server's functions it may do so with.
 *
 * Every form below was sent to a server first (SQL Server 2022 CU28, 16.0.4335.5, 2026-12-23). Each one under "refuses"
 * for its words runs there; the comment, the number and the white space forms are read there as the test says.
 */
import { describe, expect, test } from "bun:test";
import {
  assertReadingFunctions,
  calledNames,
  SYSTEM_READING_FUNCTIONS,
  systemFunctionsSql,
} from "../../src/agent-read";
import { QueryError, RefusedBeforeSendError } from "../../src/errors";

/** What a call throws, or a failure of the test when it throws nothing. */
function thrownBy(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}

/** The words of the refusal of `sql`, which has to be one made before anything was sent. */
function refusalOf(sql: string): string {
  const refused = thrownBy(() => calledNames(sql));
  expect(refused).toBeInstanceOf(RefusedBeforeSendError);
  expect(refused.message).toStartWith("The statement was not sent: ");
  return refused.message;
}

describe("calledNames", () => {
  test.each([
    ["a plain call", "SELECT f(1)", ["f"]],
    ["space and comments between the parts", "SELECT * FROM [sys] . /* a */ f -- b\n (1)", ["[sys].f"]],
    ["a comment in a comment", "SELECT f /* a /* b */ ' */ (1)", ["f"]],
    ["a bracketed and a quoted part", 'SELECT * FROM [sys]."f"(1)', ['[sys]."f"']],
    ["a bracket in a bracketed part", "SELECT [a]](1)].[f](1)", ["[a]](1)].[f]"]],
    ["the old form of a system function", "SELECT * FROM ::fn_helpcollations()", ["fn_helpcollations"]],
    ["a method of a type and of a value", "SELECT geography::Point(1, 2, 4326).STAsText()", ["Point", ".STAsText"]],
    ["a temporary name", "SELECT #f(1)", ["#f"]],
    ["letters outside ASCII", "SELECT müşteri_sayısı(1), ｄｍ_f(1)", ["müşteri_sayısı", "ｄｍ_f"]],
    ["a call after a doubled quote", "SELECT 'it''s', N'a', f(1)", ["f"]],
    ["a call after a backslash, which escapes nothing", String.raw`SELECT 'a\', f(1), ''`, ["f"]],
    ["a call after numbers", "SELECT 1, 1.5, .5, 1e5, 1.5E-3, 1e--1, 0x1F, $1.5, $.5, -$1, f(1)", ["f"]],
    ["a call after marks", "SELECT -1+2*3/4%5&6|7^~8, {d '2026-01-01'}, geography::Point(1, 2, 4326);", ["Point"]],
    ["a word of the grammar, which the lookup finds no function for", "SELECT 1 WHERE 1 IN (1)", ["IN"]],
    ["each name once", "SELECT f(1), f(2), F(3)", ["f", "F"]],
  ])("reads the names a statement calls: %s", (_label, sql, names) => {
    expect(calledNames(sql)).toEqual(names);
  });

  // The server calls the function in each of these: a name may begin with a dot, its first parts left out, and then the
  // word before that dot is one of the grammar's. So a name that begins with a plain word is given in both readings.
  test.each([
    ["SELECT * FROM sys.f(1)", ["sys.f", ".f"]],
    ["SELECT * FROM.sys.f(1)", ["FROM.sys.f", ".sys.f"]],
    ["SELECT TOP 1 . sys . f(1)", [".sys.f"]],
    ["SELECT TOP (1).sys.f(1)", ["TOP", ".sys.f"]],
    ["SELECT * FROM master..f(1)", ["master..f", "..f"]],
    ["SELECT t.doc.value('(/a)[1]', 'int'), @x.query('a') FROM t", ["t.doc.value", ".doc.value", "@x.query", ".query"]],
    ["SELECT * FROM [a.b].f(1)", ["[a.b].f"]],
  ])("reads a dotted name with and without the word it begins with: %s", (sql, names) => {
    expect(calledNames(sql)).toEqual(names);
  });

  // A `$` right before a letter begins a word: a partition function is called behind one, and so are the columns named
  // that the server gives a node or an edge table.
  test.each([
    ["SELECT $PARTITION.pf(id), COUNT(*) FROM t GROUP BY $PARTITION.pf(id)", ["$PARTITION.pf", ".pf", "COUNT"]],
    ["SELECT lab . $partition.pf(1)", ["lab.$partition.pf", ".$partition.pf"]],
    ["SELECT $from_id, l.$to_id FROM likes AS l", []],
  ])("reads the words of the language that begin with a $: %s", (sql, names) => {
    expect(calledNames(sql)).toEqual(names);
  });

  test.each([
    ["a text", "SELECT 'f(1) it''s g(1)' AS a, N'OPENQUERY(x, y)' AS b"],
    ["a comment", "SELECT 1 /* f(1) /* OPENQUERY(a) */ f(1) */ -- NEXT VALUE FOR s f(1)"],
    ["a quoted name", 'SELECT 1 AS [f(1)], 2 AS "g(1)", 3 AS [OPENQUERY]'],
    ["a name no parenthesis follows", "SELECT f, a.b FROM f AS a ORDER BY a.b"],
    ["a parenthesis no name stands before", "SELECT 1, (2), ((3)), -(4)"],
  ])("reads no name inside or as %s", (_label, sql) => {
    expect(calledNames(sql)).toEqual([]);
  });

  test.each([
    ["OPENQUERY", "SELECT * FROM OPENQUERY(PARTNER, 'SELECT 1 AS x')"],
    ["OPENQUERY", "SELECT * FROM openquery /* a */ (PARTNER, 'SELECT 1 AS x')"],
    ["OPENQUERY", "SELECT (SELECT TOP 1 x FROM OpenQuery(PARTNER, 'SELECT 1 AS x')) AS x"],
    ["OPENROWSET", "SELECT * FROM OPENROWSET('MSOLEDBSQL', 'Server=other;', 'SELECT 1 AS x')"],
    ["OPENROWSET", "SELECT * FROM OPENROWSET(BULK '/etc/hostname', SINGLE_CLOB) AS x"],
    ["OPENDATASOURCE", "SELECT * FROM OPENDATASOURCE('MSOLEDBSQL', 'Data Source=other').lab.dbo.t"],
  ])("refuses %s, which hands a text or a path to another source: %s", (word, sql) => {
    expect(refusalOf(sql)).toContain(`${word} reads a source`);
  });

  test("a name that only holds one of those words is a name", () => {
    expect(calledNames("SELECT f(my_openquery), openquery_log FROM t")).toEqual(["f"]);
  });

  test.each([
    ["SELECT NEXT VALUE FOR dbo.s AS n"],
    ["SELECT next /* a */ value -- b\n for dbo.s AS n"],
    ["SELECT 1 + NEXT VALUE FOR s OVER (ORDER BY a) FROM t"],
  ])("refuses a statement that advances a sequence: %s", (sql) => {
    expect(refusalOf(sql)).toContain("NEXT VALUE FOR advances a sequence");
  });

  test("the words of NEXT VALUE FOR apart are words", () => {
    expect(calledNames("SELECT next, value FROM t ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY")).toEqual([]);
  });

  test.each([
    ["a text", "SELECT 'a''"],
    ["a quoted name", 'SELECT "a'],
    ["a bracketed name", "SELECT [a]]"],
    ["a comment", "SELECT 1 /* a /* b */"],
  ])("refuses %s that never ends", (label, sql) => {
    expect(refusalOf(sql)).toContain(`${label} in it never ends`);
  });

  // `TOP 1sys.f()` calls the function there: a number ends where its last digit stands and the name begins.
  test.each([
    ["SELECT TOP 1sys.fn_varbintohexstr(0x01) AS a"],
    ["SELECT 1 WHERE 1=1OR 1=1"],
    ["SELECT 1e5e"],
    ["SELECT 0x1Fg"],
    ["SELECT 1.5a"],
    ["SELECT .5ş"],
    ["SELECT 1_000"],
    // An amount has no exponent: to the server this is `$1`, a name and a comment, and the call is code.
    ["SELECT $1e--'\n, f(1) --'"],
  ])("refuses a number that runs into a word: %s", (sql) => {
    expect(refusalOf(sql)).toContain("a number in it runs into a word");
  });

  // Between a currency sign and its digits the server lets spaces and one sign stand, so `$--1` and `$ --1` are the
  // amount `$-` less one, and what follows is no comment. A backslash is a currency sign to it, and so are 33
  // characters outside ASCII.
  test.each([
    ["SELECT $--1 AS a FROM OPENQUERY(PARTNER, 'SELECT 1 AS x')"],
    ["SELECT $ --1 AS a FROM sys.dm_os_enumerate_filesystem('/etc', '*')"],
    ["SELECT $-1"],
    ["SELECT $.f(1)"],
    ["SELECT $_a, $ş, $#a, $$a"],
    ["SELECT $"],
  ])("refuses a $ that stands before neither digits nor a name: %s", (sql) => {
    expect(refusalOf(sql)).toBe(
      "The statement was not sent: a $ in it has no digits right after it. Write an amount as a number.",
    );
  });

  test.each([
    ["\\", "SELECT \\--1 AS a FROM OPENQUERY(PARTNER, 'SELECT 1 AS x')"],
    ["`", "SELECT `a`"],
    ["?", "SELECT ?"],
    ["]", "SELECT a]"],
  ])("refuses a %s, which is no mark of the language: %s", (character, sql) => {
    expect(refusalOf(sql)).toBe(
      `The statement was not sent: the character ${character} in it can stand only in a text or in brackets.`,
    );
  });

  test.each([
    ["a mark", "SELECT 1 +-- a\n f(1)"],
    ["a number", "SELECT 1--1"],
    ["a number that ends in an e", "SELECT 1e---1"],
    ["an amount", "SELECT $1--1"],
    ["a name", "SELECT a/* b */ FROM t"],
    ["a text", "SELECT 'a'-- b"],
    ["a parenthesis", "SELECT f(1)/* b */"],
    ["another comment", "SELECT 1 /* a *//* b */"],
  ])("refuses a comment that begins right after %s", (_label, sql) => {
    expect(refusalOf(sql)).toBe(
      "The statement was not sent: a comment in it begins right after another character. Put a space before it.",
    );
  });

  test("reads a comment at the start and after any white space", () => {
    expect(calledNames("/* f(1) */ SELECT 5 -- f(1)\n-- f(1)\r/* f(1) */\t/* f(1) */ + g(3)")).toEqual(["g"]);
    expect(calledNames("-- f(1)\nSELECT g(3)")).toEqual(["g"]);
  });

  // Each name is a parameter of the lookup, and a request holds 2,100 of them.
  test("refuses a statement that calls more names than one lookup holds", () => {
    const calls = (count: number): string =>
      `SELECT ${Array.from({ length: count }, (_, index) => `f${index}(1)`).join(", ")}`;
    expect(calledNames(calls(2_000))).toHaveLength(2_000);
    expect(refusalOf(calls(2_001))).toBe("The statement was not sent: it calls more than 2,000 names.");
  });

  // T-SQL reads a no-break space, a zero width space and their like as white space, so a call may hide behind one.
  test.each([
    ["a no-break space", "SELECT f\u00a0(1)", "U+00A0"],
    ["a zero width space", "SELECT f\u200b(1)", "U+200B"],
    ["an ideographic space", "SELECT\u3000f(1)", "U+3000"],
    ["a pound sign, which takes a minus as a dollar sign does", "SELECT £--1", "U+00A3"],
    ["a character outside the first plane", "SELECT \u{1f600}", "U+1F600"],
  ])("refuses %s outside a text and a quoted name", (_label, sql, code) => {
    expect(refusalOf(sql)).toContain(`the character ${code} in it can stand only`);
  });

  test("reads the same characters inside a text, a quoted name and a comment as they are", () => {
    expect(calledNames("SELECT '\u00a0', [\u200b] /* \u3000 */ FROM f(1) -- \u{1f600}")).toEqual(["f"]);
  });

  test("a line comment ends at a line feed and at a carriage return, as it does there", () => {
    expect(calledNames("SELECT 1 -- f(1)\n, g(1) -- '\r, h(1)")).toEqual(["g", "h"]);
  });
});

describe("systemFunctionsSql", () => {
  test("lets the server resolve each name and lists the functions of its own among them", () => {
    const sql = systemFunctionsSql(2);
    expect(sql).toContain("VALUES (@n0), (@n1)");
    expect(sql).toContain("o.object_id = OBJECT_ID(called.name)");
    expect(sql).toContain("sys.system_objects");
  });
});

describe("assertReadingFunctions", () => {
  test("lets the functions known to only read pass, in the server's own spelling", () => {
    expect(() => assertReadingFunctions([...SYSTEM_READING_FUNCTIONS].map((name) => ({ name })))).not.toThrow();
    expect(() => assertReadingFunctions([])).not.toThrow();
  });

  test("names each function that is not", () => {
    const refused = thrownBy(() =>
      assertReadingFunctions([
        { name: "dm_os_file_exists" },
        { name: "fn_listextendedproperty" },
        { name: "dm_os_enumerate_filesystem" },
      ]),
    );
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toBe(
      "The statement was not sent: it calls sys.dm_os_file_exists and sys.dm_os_enumerate_filesystem, " +
        "not among the server's functions known to only read what its databases hold.",
    );
  });

  // The files, the addresses and the statement texts of the functions SQL Server 2022 ships, by their parameters.
  test.each([
    "dm_exec_describe_first_result_set",
    "dm_os_enumerate_filesystem",
    "dm_os_file_exists",
    "dm_xcs_enumerate_blobdirectory",
    "fn_dump_dblog",
    "fn_get_audit_file",
    "fn_ledger_retrieve_digests_from_url",
    "fn_trace_gettable",
    "fn_xcs_get_file_rowcount",
    "fn_xe_file_target_read_file",
  ])("%s takes a path, an address or a statement, so it is on no list", (name) => {
    expect(SYSTEM_READING_FUNCTIONS.has(name)).toBe(false);
  });

  test("a row that names nothing is refused", () => {
    expect(thrownBy(() => assertReadingFunctions([{}]))).toBeInstanceOf(RefusedBeforeSendError);
  });

  test("its refusal is no statement error, which would say the server judged the statement", () => {
    expect(thrownBy(() => assertReadingFunctions([{ name: "fn_dblog" }]))).not.toBeInstanceOf(QueryError);
  });
});
