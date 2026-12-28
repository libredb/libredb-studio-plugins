/** What the products say of a failure, in the words they were measured to use, as the package answers it. */
import { describe, expect, test } from "bun:test";
import { SessionGoneError } from "../../src/errors";
import { SERVER_TEXT_MAX_CHARACTERS, serverFailure, sessionRefused } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";

const status = (message: string, sqlState?: string, errorCode?: number) => ({ code: 3, message, sqlState, errorCode });
const KYUUBI =
  "org.apache.kyuubi.KyuubiSQLException: org.apache.kyuubi.KyuubiSQLException: Error operating ExecuteStatement: ";
const TRACE = "\n\n\tat org.apache.spark.sql.catalyst.parser.ParseException.withCommand(parsers.scala:257)\n\tat a.b.C";

describe("the reason", () => {
  test.each([
    [
      "Hive, a parse error",
      status(
        "Error while compiling statement: FAILED: ParseException line 1:0 cannot recognize input near 'SELEC' '1' '<EOF>'; Query ID: hive_20261228151822_d748ca3e-5297-491b-9473-007486d4321e",
        "42000",
        40_000,
      ),
      "SELEC 1",
      "ParseException line 1:0 cannot recognize input near 'SELEC' '1' '<EOF>'",
      { engineCode: "40000", sqlState: "42000", position: 1 },
    ],
    [
      "Hive, a failure while it runs",
      status(
        "Error while compiling statement: org.apache.hadoop.hive.ql.metadata.HiveException: ASSERT_TRUE(): assertion failed.; Query ID: hive_20261228151751_35d0f598",
      ),
      "SELECT assert_true(false)",
      "ASSERT_TRUE(): assertion failed.",
      {},
    ],
    [
      "Kyuubi, a parse error",
      status(
        `${KYUUBI}org.apache.spark.sql.catalyst.parser.ParseException: \n[PARSE_SYNTAX_ERROR] Syntax error at or near 'SELECT': extra input 'SELECT'.(line 1, pos 10)\n\n== SQL ==\nSELECT 1; SELECT 2\n----------^^^${TRACE}`,
        undefined,
        0,
      ),
      "SELECT 1; SELECT 2",
      "[PARSE_SYNTAX_ERROR] Syntax error at or near 'SELECT': extra input 'SELECT'.(line 1, pos 10)\n\n== SQL ==\nSELECT 1; SELECT 2\n----------^^^",
      { engineCode: "PARSE_SYNTAX_ERROR", position: 11 },
    ],
    [
      "Kyuubi, a name it does not know",
      status(
        `${KYUUBI}org.apache.spark.sql.AnalysisException: [UNRESOLVED_COLUMN.WITH_SUGGESTION] A column with name \`nope\` cannot be resolved.; line 2 pos 1;\n'Project ['nope]${TRACE}`,
      ),
      "SELECT\n nope",
      "[UNRESOLVED_COLUMN.WITH_SUGGESTION] A column with name `nope` cannot be resolved.; line 2 pos 1;\n'Project ['nope]",
      { engineCode: "UNRESOLVED_COLUMN.WITH_SUGGESTION", position: 9 },
    ],
    [
      "Impala, a name it does not know",
      status(
        "Query b149e0bab937c213:3045564b00000000 failed:\nAnalysisException: Could not resolve 'nope'\n\n",
        "HY000",
      ),
      "SELECT nope",
      "AnalysisException: Could not resolve 'nope'",
      { sqlState: "HY000" },
    ],
  ] as const)("%s", (_label, said, statement, message, facts) => {
    const failure = serverFailure(said, [], statement);
    expect([failure.kind, failure.message, failure.facts]).toEqual(["query", message, facts]);
  });

  test("a failure without words says so, and long ones are cut", () => {
    expect(serverFailure({ code: 3, message: undefined, sqlState: undefined, errorCode: undefined }, []).message).toBe(
      "The server refused the statement and gave no reason.",
    );
    expect(serverFailure(status("x".repeat(100_000)), []).message).toHaveLength(SERVER_TEXT_MAX_CHARACTERS + 3);
    expect(serverFailure(status("a\0b\u0007\tc"), []).message).toBe("ab\tc");
  });
});

describe("the kind", () => {
  test.each([
    status("Error while compiling statement: FAILED: HiveAccessControlException Permission denied: user [a]", "42000"),
    status("denied", "42501"),
    status("Query 1:2 failed:\nAuthorizationException: User 'a' does not have privileges to execute 'DROP'"),
    status(`${KYUUBI}org.apache.kyuubi.plugin.spark.authz.AccessControlException: Permission denied`),
  ])("a missing right is a permission: %j", (said) => {
    expect(serverFailure(said, [], "DROP TABLE t").kind).toBe("permission");
  });

  test("the words of a statement a server repeats change no kind", () => {
    const said = status(
      "Query 1:2 failed:\nAnalysisException: no 'AuthorizationException' and 'Invalid SessionHandle'",
    );
    expect(serverFailure(said, []).kind).toBe("query");
  });

  test.each([
    "Invalid SessionHandle: SessionHandle [f04da072]",
    "Invalid session id: f04da0728efe04f9:94e392da31ef28ab\n",
    "org.apache.kyuubi.KyuubiSQLException: Invalid SessionHandle [f04da072]",
  ])("a session the server ended: %j", (message) => {
    expect(serverFailure(status(message), [])).toBeInstanceOf(SessionGoneError);
  });

  test("a refused session is a failure of the connection, a missing database one of its settings", () => {
    expect(sessionRefused(status("Failed to open new session: Database a does not exist"), [], "a")).toMatchObject({
      kind: "config",
      message: 'Database "a" does not exist on this server, or this user may not see it.',
    });
    expect(sessionRefused(status("no room"), [], "a")).toMatchObject({
      kind: "connection",
      message: "The server opened no session: no room",
    });
    expect(sessionRefused(status("no", "42501"), [], "a").kind).toBe("permission");
  });
});

describe("the position", () => {
  test.each([
    ["past the end of its line", "SemanticException Line 1:40 x", "SELECT 1"],
    ["on a line the text has not", "ParseException line 3:0 x", "SELECT 1"],
    ["behind a character that counts twice", "ParseException line 1:12 x", "SELECT '\u{1f600}' x"],
    ["in words that are the statement's", "SemanticException no 'line 1:2 '", "SELECT 'line 1:2 '"],
    ["by a caret under a part of its line", "ParseException: Syntax error in line 1:\n...x y\n   ^\n", "SELECT x y"],
  ])("a place %s is not said", (_label, message, statement) => {
    expect(serverFailure(status(message), [], statement).facts.position).toBeUndefined();
  });

  test("a place at the end of the text is one past it", () => {
    const said = status("ParseException line 1:8 cannot recognize input near '<EOF>'");
    expect(serverFailure(said, [], "SELECT 1").facts.position).toBe(9);
  });
});

test("a text that holds the password in any form is withheld whole", () => {
  const password = "pass-of-alice";
  const forms = secretForms([password]);
  for (const held of [password, Buffer.from(`alice:${password}`).toString("base64"), encodeURIComponent(password)]) {
    for (const said of [`no ${held}`, `${"x".repeat(SERVER_TEXT_MAX_CHARACTERS)}${held}`, `x\n\tat a.b(${held})`]) {
      expect(serverFailure(status(said), forms).message).toBe(
        "(the server's text was withheld because it contained the configured credential)",
      );
    }
  }
});

test("the cause at the bottom of a Java trace is told with the failure at its top", () => {
  const message = [
    "org.apache.kyuubi.KyuubiSQLException: org.apache.kyuubi.KyuubiSQLException: Error operating ExecuteStatement: org.apache.spark.SparkException: Job aborted due to stage failure: [TASK_WRITE_FAILED] Task failed while writing rows.",
    "\tat org.apache.spark.sql.errors.QueryExecutionErrors$.taskFailedWhileWritingRowsError(QueryExecutionErrors.scala:774)",
    "Caused by: org.apache.spark.SparkException: a cause between",
    "\tat org.apache.spark.sql.execution.Some.run(Some.scala:1)",
    "Caused by: org.apache.spark.SparkUpgradeException: [INCONSISTENT_BEHAVIOR_CROSS_VERSION.WRITE_ANCIENT_DATETIME] You may get a different result",
    "due to the upgrading to Spark >= 3.0.",
    "\tat org.apache.spark.sql.errors.QueryExecutionErrors$.x(QueryExecutionErrors.scala:785)",
    "\t... 17 more",
  ].join("\n");
  const failure = serverFailure({ code: 5, sqlState: undefined, errorCode: undefined, message }, []);
  expect(failure.message).toBe(
    [
      "Job aborted due to stage failure: [TASK_WRITE_FAILED] Task failed while writing rows.",
      "Caused by: [INCONSISTENT_BEHAVIOR_CROSS_VERSION.WRITE_ANCIENT_DATETIME] You may get a different result",
      "due to the upgrading to Spark >= 3.0.",
    ].join("\n"),
  );
});

test("a cause the failure's own words hold already is not said twice", () => {
  const message =
    "Job aborted: Unsupported data type.\n\tat a.b.C.d(C.scala:1)\nCaused by: x.Y: Unsupported data type.\n\tat a.b.C.d(C.scala:1)";
  const failure = serverFailure({ code: 5, sqlState: undefined, errorCode: undefined, message }, []);
  expect(failure.message).toBe("Job aborted: Unsupported data type.");
});
