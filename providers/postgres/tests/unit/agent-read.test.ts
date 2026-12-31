/**
 * The functions an agent's read names, read from its text as PostgreSQL's own lexer reads it, and which of them the
 * server's catalog says a read may not call.
 *
 * Every spelling below was run against a server first (PostgreSQL 17.11 and CockroachDB 26.4.1, 2026-12-23): each one
 * under "names a called function" calls the function there, and each one under "refuses a text" either ends somewhere
 * else on another server or under another setting, or hides its code from any reading of the text.
 */
import { describe, expect, test } from "bun:test";
import {
  AGENT_FUNCTIONS_SQL,
  assertReadingFunctions,
  type CatalogFunction,
  functionNames,
  functionsNamed,
} from "../../src/agent-read";
import { QueryError, RefusedBeforeSendError } from "../../src/errors";
import { EXTENSION_READING_FUNCTIONS, SERVER_READING_FUNCTIONS } from "../../src/reading-functions";

/** What a call throws, or a failure of the test when it throws nothing. */
function thrownBy(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}

describe("functionNames", () => {
  test.each([
    ["a plain call", "SELECT pg_terminate_backend(1)", ["pg_terminate_backend"]],
    ["a call in capitals", "SELECT PG_Terminate_Backend(1)", ["pg_terminate_backend"]],
    ["a qualified call", "SELECT pg_catalog . pg_terminate_backend(1)", ["pg_terminate_backend"]],
    ["a quoted call", 'SELECT "pg_terminate_backend"(1)', ["pg_terminate_backend"]],
    ["a quoted name kept in its case", 'SELECT "Close_Month"(1)', ["Close_Month"]],
    ["a comment before the parenthesis", "SELECT f /* a /* b */ c */ -- d\n (1)", ["f"]],
    ["every white space the lexer knows", "SELECT f \t\n\r\f\v(1)", ["f"]],
    ["a call after a leading semicolon", "; SELECT f(1)", ["f"]],
    ["a call in the FROM list", "SELECT * FROM ONLY t, LATERAL f(t.a) AS x", ["f"]],
    ["a call after a comment that ends in a carriage return and a line feed", "SELECT 1 -- it's\r\n, f(1)", ["f"]],
    ["a call after an E literal with doubled backslashes", String.raw`SELECT E'a\\', f(1)`, ["f"]],
    ["a call after a doubled quote", "SELECT 'it''s', f(1)", ["f"]],
    ["a call after a dollar quoted text", "SELECT $a$ ' $$ $b$ $a$, f(1)", ["f"]],
    ["a call after a parameter", "SELECT $1, f(1)", ["f"]],
    // Every character outside ASCII is a letter to the server, so `a→$$` is one name and opens no dollar quote.
    ["a call between two names that end in dollar signs", "SELECT 1 AS a→$$ , f(1) AS b→$$", ["f"]],
    ["a call beside names outside ASCII", 'SELECT f(o.größe) AS größe FROM "Aufträge" o', ["f"]],
  ])("names a called function: %s", (_label, sql, called) => {
    expect(functionNames(sql).called).toEqual(called);
  });

  test.each([
    ["a single quoted text", "SELECT 'f(1)' AS a, 'it''s f(1)' AS b"],
    ["a dollar quoted text", "SELECT $$ f(1) $$ AS a, $_a$ → f(1) $_a$ AS b, $a1$ f(1) $$ $a1$ AS c"],
    ["a comment", "SELECT 1 /* f(1) /* f(1) */ f(1) */ -- f(1)"],
    ["a quoted name", 'SELECT 1 AS "f(1)"'],
    ["a name no parenthesis follows", "SELECT f, a FROM f ORDER BY f"],
  ])("names no function inside %s", (_label, sql) => {
    expect(functionNames(sql)).toEqual({ called: [], dotted: [] });
  });

  // `x.f` calls `f(x)` where `x` has no column of that name.
  test.each([
    ["a value", "SELECT (999999999).pg_terminate_backend", ["pg_terminate_backend"]],
    ["a value and a quoted name", 'SELECT (999999999) . /* a */ "pg_terminate_backend"', ["pg_terminate_backend"]],
    ["a name of the FROM list", "SELECT p.pg_terminate_backend FROM generate_series(1, 2) p", ["pg_terminate_backend"]],
    ["the last word of the text", "SELECT o.status FROM orders o WHERE o.id = o.other", ["status", "id", "other"]],
  ])("names what stands after a dot apart from a call: %s", (_label, sql, dotted) => {
    expect(functionNames(sql).dotted).toEqual(dotted);
  });

  test("a qualified call is a call and no attribute", () => {
    expect(functionNames("SELECT cron.schedule('a', 'b')")).toEqual({ called: ["schedule"], dotted: [] });
  });

  test("each name is given once, however often it is used", () => {
    expect(functionNames("SELECT f(1), F(2), o.a, o.a FROM o")).toEqual({ called: ["f"], dotted: ["a"] });
  });

  // In a database of a single byte encoding PostgreSQL folds the letters outside ASCII too.
  test("a name outside ASCII after a dot is given in both foldings", () => {
    expect(functionNames('SELECT o.GRÖSSE, o.ÇİZ, o."GRÖSSE" FROM o').dotted).toEqual([
      "grÖsse",
      "grösse",
      "Çİz",
      "çiz",
      "GRÖSSE",
    ]);
  });

  // CockroachDB folds every letter of a name without quotes, composes a letter and its mark in quotes too, and takes
  // a quoted "schema.name" for the function of that schema: each of the first seven calls a function there whose name
  // is written otherwise.
  test.each([
    ["the Kelvin sign for a k", "SELECT pg_bac\u212Aend_pid()", "pg_bac\u212Aend_pid"],
    ["a dotted capital I", "SELECT gen_random_uu\u0130d()", "gen_random_uu\u0130d"],
    ["a dotless i", "SELECT pg_try_adv\u0131sory_lock(1)", "pg_try_adv\u0131sory_lock"],
    ["a letter and its mark apart, in quotes", 'SELECT app."mu\u0308d"()', "mu\u0308d"],
    ["a schema in other letters", "SELECT crdb_\u0131nternal.scatter(1)", "crdb_\u0131nternal"],
    ["a schema and a name in one pair of quotes", `SELECT "pg_catalog.setseed"(0.5)`, "pg_catalog.setseed"],
    ["the same of the internals", `SELECT "crdb_internal.scatter" /* a */ (1)`, "crdb_internal.scatter"],
    ["a space in quotes", 'SELECT "Monthly Total"(1)', "Monthly Total"],
    ["a quote in quotes", 'SELECT "a""b"(1)', 'a"b'],
    ["an empty name", 'SELECT ""(1)', ""],
    ["a schema that holds a dot", 'SELECT "a.b".f(1)', "a.b"],
    ["a name of its own", "SELECT größe(1)", "größe"],
    ["the columns of a query", "WITH größe(a) AS (SELECT 1) SELECT a FROM größe", "größe"],
  ])("refuses a name before a parenthesis that holds more than plain letters: %s", (_label, sql, name) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toBe(
      `The statement was not sent: "${name}" stands before a parenthesis in it, and servers look such a name up in ` +
        "different ways. Only ASCII letters, digits, _ and $ can stand in a name there.",
    );
  });

  test("reads such a name where no parenthesis follows it", () => {
    const sql = `SELECT "Unit Price" * (2), o."a.b", "größe" IN (1) FROM "Order Details" AS o, f(1) AS "my f"`;
    expect(functionNames(sql)).toEqual({ called: ["in", "f"], dotted: ["a.b"] });
  });

  test.each([
    ["a backslash before the quote that ends it", String.raw`SELECT 'a\' , f(1) , '`],
    ["a backslash before a doubled quote", String.raw`SELECT E'a\'' , f(1) , '`],
    ["a lone backslash", String.raw`SELECT 1 WHERE 'a' LIKE 'b' ESCAPE '\'`],
    ["three backslashes", String.raw`SELECT E'a\\\' , f(1)'`],
  ])("refuses a text whose literal ends by a setting of the server: %s", (_label, sql) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toContain("a backslash stands before a quote");
    expect(refused.message).toContain("Double the quote");
    expect(refused.message).toContain(String.raw`E'\\'`);
  });

  test("refuses a comment with a carriage return in it, which ends it on one server and not on another", () => {
    const refused = thrownBy(() => functionNames("SELECT 1 -- x\r'\n, f(1) --'"));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toContain("carriage return");
  });

  test.each([
    ["a text", "SELECT 'a"],
    ["a text that ends in a doubled quote", "SELECT 'a''"],
    ["a quoted name", 'SELECT "a'],
    ["a dollar quoted text", "SELECT $a$ f(1) $b$"],
    ["a comment", "SELECT 1 /* a /* b */"],
  ])("refuses %s that never ends", (_label, sql) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toContain("never ends");
  });

  // The driver sends half a character as U+FFFD, and a database keeps some letters as one: both tags of the first text
  // are the same to the server, which reads two texts and the call between them.
  test.each([
    ["halves of characters", "SELECT $\uD800$ a $\uDFFF$, f(1), $\uDFFF$ b $\uD800$"],
    ["a letter", "SELECT $→$ f(1) $→$"],
    ["a letter after plain ones", "SELECT $a1é$ f(1) $a1é$"],
  ])("refuses a dollar quoted text whose tag is no plain one: %s", (_label, sql) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toContain("outside ASCII");
  });

  // CockroachDB calls a function by its number, `[FUNCTION 100121]()`, and folds the word as it folds a name.
  test.each([
    ["its number", "SELECT [FUNCTION 100121]()"],
    ["its number, with comments around it", "SELECT [ /* a */ FuNcTiOn 100121 ] /* b */ -- c\n ()"],
    ["its number, the word in other letters", "SELECT [FUNCT\u0130ON 100121]()"],
    ["its number in the FROM list", "SELECT * FROM [FUNCTION 100121](1)"],
    ["its number after CALL", "CALL [FUNCTION 100121]()"],
  ])("refuses a call that does not name its function: by %s", (_label, sql) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toContain("does not name its function");
  });

  test("reads a subscript, an array and a slice, which no parenthesis follows", () => {
    const sql = "SELECT (a)[1], ARRAY[f(1), 2][1:2], b[1] IN (1, 2), (ARRAY[3])[1] FROM t";
    expect(functionNames(sql).called).toEqual(["select", "f", "in"]);
  });

  // To CockroachDB `#--` is the operator `#-` and a minus, and `//*` an operator and a star.
  test.each([
    ["a number sign", "SELECT '{}'::jsonb #--NULL, f(1)"],
    ["two number signs", "SELECT 1 ##--f(1)\n 2"],
    ["another operator", "SELECT 2 +/* ' */ f(1)"],
    ["a slash", "SELECT 2 //* ' */ f(1)"],
    ["a number", "SELECT 1--1"],
    ["a name", "SELECT a/* b */ FROM t"],
    ["a text", "SELECT 'a'-- b"],
    ["a parenthesis", "SELECT f(1)/* b */"],
    ["a comma", "SELECT 1,-- b\n 2"],
    ["another comment", "SELECT 1 /* a *//* b */"],
  ])("refuses a comment that begins right after %s", (_label, sql) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toBe(
      "The statement was not sent: a comment in it begins right after another character, where servers disagree " +
        "on what is a comment. Put a space before it.",
    );
  });

  test("reads a comment at the start and after any white space", () => {
    expect(functionNames("/* f(1) */ SELECT 5 # -- f(1)\n-- f(1)\r\n/* f(1) */\t/* f(1) */ g(3)").called).toEqual([
      "g",
    ]);
    expect(functionNames("-- f(1)\nSELECT g(3)").called).toEqual(["g"]);
  });

  test.each([['SELECT U&"pg_terminate\\005fbackend"(1)'], ['SELECT u&"f"(1)']])(
    "refuses a name written in Unicode escapes: %s",
    (sql) => {
      const refused = thrownBy(() => functionNames(sql));
      expect(refused).toBeInstanceOf(RefusedBeforeSendError);
      expect(refused.message).toContain("Unicode escapes");
    },
  );

  test("reads a Unicode escaped text, and a name that only ends in a u, as they are", () => {
    expect(functionNames(`SELECT U&'d\\0061t' , f(1), menu&"a"(1)`).called).toEqual(["f", "a"]);
  });

  // CockroachDB 26.4.1 runs the block of `EXPLAIN ANALYZE DO` too, so where the word stands does not matter.
  test.each([
    ["DO $$BEGIN PERFORM f(1); END$$"],
    ["/* a */ do 'BEGIN PERFORM f(1); END'"],
    ["; DO LANGUAGE sql 'x'"],
    ["EXPLAIN ANALYZE DO $$BEGIN PERFORM f(1); END$$"],
    ["SELECT 1 AS do"],
  ])("refuses the word DO, which opens a block whose code is a text: %s", (sql) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toBe(
      "The statement was not sent: the word DO opens a block whose code is a text, which is not read here. " +
        "A name spelled so goes in double quotes.",
    );
  });

  // CockroachDB's `pg_proc` leaves functions of this schema out, `execute_internally`, which runs a text, among them.
  test.each([
    ["a plain call", "SELECT * FROM crdb_internal.execute_internally('SELECT 1')", "crdb_internal.execute_internally"],
    ["quoted names", 'SELECT "crdb_internal" . /* a */ "force_panic" (1)', "crdb_internal.force_panic"],
    ["a name in capitals", "SELECT CRDB_INTERNAL.scatter(1)", "crdb_internal.scatter"],
  ])("refuses a call into crdb_internal that is not known to only read: %s", (_label, sql, name) => {
    const refused = thrownBy(() => functionNames(sql));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toContain(name);
  });

  test("reads a call into crdb_internal that only reads, a table there, and a function of that name elsewhere", () => {
    const sql =
      "SELECT crdb_internal.cluster_name(), app.scatter(1), q.query FROM crdb_internal.cluster_queries q, scatter(1)";
    expect(functionNames(sql)).toEqual({ called: ["cluster_name", "scatter"], dotted: ["query", "cluster_queries"] });
  });

  test("reads a name that only looks like the word DO", () => {
    expect(functionNames('SELECT x.do, "do", done, a_do FROM t x')).toEqual({ called: [], dotted: ["do"] });
  });

  // A reading that starts over at each character of a text this long takes far longer than a test is given.
  test("reads a long text of quotes, dollars, comments and backslashes in one pass", () => {
    const parts = ["''''", '""""', "$a $b $$x$$ ", "/*/**/*/ ", "-- a\n", "a.b ", String.raw`'\\\\' `, "((("];
    const long = parts.map((part) => part.repeat(50_000)).join(" ");
    expect(functionNames(`${long} f(1)`)).toEqual({ called: ["f"], dotted: ["b"] });
    expect(functionNames(`'${"\\".repeat(500_000)}' f(1)`).called).toEqual(["f"]);
  });
});

describe("assertReadingFunctions", () => {
  const listed = (row: Partial<CatalogFunction>): CatalogFunction => ({
    schema: "pg_catalog",
    name: "f",
    volatile: true,
    definer: false,
    trusted: false,
    extension: null,
    ...row,
  });
  const refusal = (...rows: Partial<CatalogFunction>[]): Error =>
    thrownBy(() => assertReadingFunctions(rows.map(listed)));

  test("admits a statement whose names the catalog lists nothing for", () => {
    expect(() => assertReadingFunctions([])).not.toThrow();
  });

  test.each([
    ["one of the server's that only reads", { name: "pg_relation_size" }],
    ["one of the server's written in SQL that only reads", { name: "pg_sleep_for", trusted: true }],
    ["one of an extension's that only reads", { schema: "public", name: "uuid_generate_v4", extension: "uuid-ossp" }],
    ["one of the database's own", { schema: "app", name: "total", trusted: true }],
    [
      "one of the database's own that is declared STABLE and has the name of one that runs a text",
      { schema: "app", name: "crosstab", volatile: false, definer: true },
    ],
  ])("admits %s", (_label, row) => {
    expect(() => assertReadingFunctions([listed(row)])).not.toThrow();
  });

  test.each([
    ["one of the server's", { name: "pg_terminate_backend" }, "pg_catalog.pg_terminate_backend"],
    ["one of the server's written in SQL", { name: "new_in_20", trusted: true }, "pg_catalog.new_in_20"],
    [
      "one of CockroachDB's",
      { schema: "information_schema", name: "crdb_pin_plan_gist" },
      "information_schema.crdb_pin_plan_gist",
    ],
    [
      "one of an extension's in C",
      { schema: "public", name: "dblink_exec", extension: "dblink" },
      "public.dblink_exec",
    ],
    [
      "one of an extension's in PL/pgSQL",
      { name: "run_command_on_workers", trusted: true, extension: "citus" },
      "pg_catalog.run_command_on_workers",
    ],
    [
      "one of an extension's that has the name of a reader of another",
      { schema: "public", name: "uuid_generate_v4", extension: "other" },
      "public.uuid_generate_v4",
    ],
    [
      "one of an extension's that runs a statement given as text",
      { schema: "public", name: "crosstab", volatile: false, extension: "tablefunc" },
      "public.crosstab",
    ],
    ["one of the database's own in C", { schema: "app", name: "f" }, "app.f"],
    ["one of the database's own with its owner's rights", { schema: "app", trusted: true, definer: true }, "app.f"],
    [
      "one of the database's own that has the name of a reader",
      { schema: "public", name: "random", trusted: true, definer: true },
      "public.random",
    ],
  ])("refuses %s, by name", (_label, row, name) => {
    const refused = refusal(row);
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect(refused.message).toContain(name);
  });

  // PostGIS declares some of these STABLE and some IMMUTABLE.
  test.each([
    ["address_standardizer", "debug_standardize_address"],
    ["address_standardizer", "standardize_address"],
    ["postgis", "st_findextent"],
    ["postgis_raster", "_st_mapalgebra"],
    ["postgis_raster", "_st_valuecount"],
    ["postgis_raster", "st_mapalgebra"],
    ["postgis_raster", "st_mapalgebraexpr"],
    ["postgis_raster", "st_mapalgebrafct"],
    ["postgis_raster", "st_mapalgebrafctngb"],
    ["postgis_raster", "st_valuecount"],
    ["postgis_raster", "st_valuepercent"],
    ["postgis_topology", "totaltopologysize"],
  ])(
    "refuses the function of %s that runs a text it is given, and admits another of its name: %s",
    (extension, name) => {
      const row = { schema: "public", name, volatile: false };
      expect(refusal({ ...row, extension }).message).toBe(
        `The statement was not sent: it uses the name of public.${name}, which runs a statement given to it as a text, and that text is not read here.`,
      );
      expect(() => assertReadingFunctions([listed({ ...row, schema: "app" })])).not.toThrow();
      expect(AGENT_FUNCTIONS_SQL).toMatch(new RegExp(`[{,]${name}[,}]`));
    },
  );

  test.each([["volatile"], ["definer"], ["trusted"]])("refuses a row that does not say whether it is %s", (fact) => {
    const own = { schema: "app", volatile: true, definer: false, trusted: true };
    expect(() => assertReadingFunctions([listed(own)])).not.toThrow();
    expect(refusal({ ...own, ...(fact === "volatile" ? { definer: true } : {}), [fact]: undefined }).message).toContain(
      "app.f",
    );
  });

  test("names each function once and all of them", () => {
    const { message } = refusal(
      { name: "pg_notify" },
      { name: "pg_notify" },
      { name: "lo_unlink" },
      { name: "random" },
    );
    expect(message).toContain("pg_catalog.pg_notify and pg_catalog.lo_unlink");
    expect(message).not.toContain("random");
  });

  test("gives each kind of refusal its own reason, and the way out only where there is one", () => {
    expect(refusal({ name: "pg_notify" }).message).toBe(
      "The statement was not sent: it uses the name of pg_catalog.pg_notify, which the server declares VOLATILE and which is not among the functions known to only read.",
    );
    expect(refusal({ schema: "app", trusted: true, definer: true }).message).toBe(
      "The statement was not sent: it uses the name of app.f, which is declared VOLATILE and runs with its owner's rights or in an untrusted language. A function that only reads can be declared STABLE, and an alias can have another name.",
    );
    const crosstab = { schema: "public", name: "crosstab", volatile: false, extension: "tablefunc" };
    expect(refusal({ schema: "crdb_internal", name: "" }).message).toBe(
      "The statement was not sent: the search path holds crdb_internal, so a plain name can call any function of that schema. Give the role a search path without it.",
    );
    expect(refusal(crosstab, { name: "pg_notify" }).message).toBe(
      "The statement was not sent: it uses the name of public.crosstab, which runs a statement given to it as a text, and that text is not read here. Also, it uses the name of pg_catalog.pg_notify, which the server declares VOLATILE and which is not among the functions known to only read.",
    );
  });
});

describe("functionsNamed", () => {
  type Sent = { readonly sql: string; readonly values: unknown[] };
  const reader = (rows: unknown[]) => {
    const sent: Sent[] = [];
    return {
      sent,
      query: async (sql: string, values: unknown[]) => {
        sent.push({ sql, values });
        return { rows };
      },
    };
  };

  test("asks nothing for a statement that names no function", async () => {
    const client = reader([]);
    expect(await functionsNamed(client, functionNames("SELECT 1 AS ok"))).toEqual([]);
    expect(client.sent).toEqual([]);
  });

  test("asks the catalog once, the called names apart from those after a dot", async () => {
    const row = { schema: "app", name: "f", volatile: true, definer: false, trusted: true, extension: null };
    const client = reader([row]);
    expect(await functionsNamed(client, functionNames("SELECT f(o.id), o.total FROM app.orders o"))).toEqual([row]);
    expect(client.sent).toEqual([{ sql: AGENT_FUNCTIONS_SQL, values: [["f"], ["id", "total", "orders"]] }]);
  });

  // CockroachDB's `crdb_internal.log` is VOLATILE, and `log(10)` is the logarithm.
  test("the lookup leaves out the schema the text decides on, and says whether a plain name finds it", () => {
    expect(AGENT_FUNCTIONS_SQL).toContain("NOT n.nspname OPERATOR(pg_catalog.=) 'crdb_internal'");
    expect(AGENT_FUNCTIONS_SQL).toContain(
      "'crdb_internal' OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(false))",
    );
  });

  // Once `pg_catalog` is named in a `search_path`, a schema ahead of it shadows its relations, functions and operators.
  test("the lookup names every relation, function, operator and type in pg_catalog", () => {
    for (const relation of ["pg_proc", "pg_namespace", "pg_language", "pg_depend", "pg_extension"]) {
      expect(AGENT_FUNCTIONS_SQL).toContain(`pg_catalog.${relation}`);
      expect(AGENT_FUNCTIONS_SQL).not.toMatch(new RegExp(String.raw`(?<!pg_catalog\.)\b${relation}\b`));
    }
    expect(AGENT_FUNCTIONS_SQL).not.toMatch(
      /(?<!pg_catalog\.)\b(?:pg_function_is_visible|current_schemas|cardinality)\s*\(/,
    );
    expect(AGENT_FUNCTIONS_SQL).not.toMatch(/::(?!pg_catalog\.)/);
    const bare = AGENT_FUNCTIONS_SQL.replace(/OPERATOR\(pg_catalog\.[-<>=]+\)/g, "").replace(/'[^']*'/g, "''");
    expect(bare).not.toMatch(/[-+*/<>=~!@#%^&|`?]|\bIN\b|\bLIKE\b|\bBETWEEN\b/);
  });
});

describe("the functions known to only read", () => {
  const lists = [...SERVER_READING_FUNCTIONS, ...EXTENSION_READING_FUNCTIONS];

  test.each(lists)("of %s are exact names, each once and in order", (_origin, names) => {
    expect([...names]).toEqual([...new Set(names)].toSorted());
    for (const name of names) expect(name).toMatch(/^[a-z_][a-z0-9_]*$/);
  });

  test("hold none that acts on another session, on the server or on what the transaction does not roll back", () => {
    const acting = [
      "pg_terminate_backend",
      "pg_cancel_backend",
      "pg_reload_conf",
      "pg_rotate_logfile",
      "pg_switch_wal",
      "pg_create_restore_point",
      "pg_promote",
      "pg_logical_emit_message",
      "pg_notify",
      "set_config",
      "setseed",
      "nextval",
      "setval",
      "pg_advisory_lock",
      "pg_try_advisory_lock",
      "pg_stat_reset",
      "pg_export_snapshot",
      "pg_read_file",
      "pg_ls_dir",
      "lo_import",
      "lo_export",
      "lo_unlink",
      "query_to_xml",
      "ts_stat",
      "pg_logical_slot_get_changes",
      "pg_replication_slot_advance",
    ];
    expect([...SERVER_READING_FUNCTIONS.values()].flat().filter((name) => acting.includes(name))).toEqual([]);
    expect(EXTENSION_READING_FUNCTIONS.has("dblink")).toBe(false);
  });
});

test("a refusal before the send is no statement error of the server's", () => {
  expect(new RefusedBeforeSendError("x")).not.toBeInstanceOf(QueryError);
});
