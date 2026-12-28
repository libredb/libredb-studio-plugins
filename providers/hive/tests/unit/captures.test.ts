/** What the package reads from the replies real servers sent (tests/fixtures/README.md). */
import { describe, expect, test } from "bun:test";
import hive from "../fixtures/hive-4.2.1/replies.json" with { type: "json" };
import impala from "../fixtures/impala-4.5.3/replies.json" with { type: "json" };
import kyuubi from "../fixtures/kyuubi-1.13.0/replies.json" with { type: "json" };
import { columnsOf, rowsOf } from "../../src/columns";
import { productOf } from "../../src/product";
import { serverFailure } from "../../src/server-failure";
import { decodeReply, MessageScanner, type ThriftStruct } from "../../src/thrift/codec";
import {
  closeImpalaOperation,
  executeStatement,
  fetchResults,
  getInfo,
  getOperationStatus,
  getResultSetMetadata,
  openSession,
  succeeded,
} from "../../src/thrift/messages";

interface Captured {
  readonly call: string;
  readonly statement?: string;
  readonly message?: string;
  readonly reply: string;
}
type Replies = Readonly<Record<string, Captured>>;

const SERVERS: Readonly<Record<string, Replies>> = { hive, impala, kyuubi };
const HANDLE = { guid: Buffer.alloc(16), secret: Buffer.alloc(16) };
const OPERATION = { ...HANDLE, type: 0, hasResultSet: true };

function replyOf(replies: Replies, name: string): { readonly answer: ThriftStruct; readonly bytes: Buffer } {
  const captured = replies[name];
  if (captured === undefined) throw new Error(`no reply was captured for ${name}`);
  const bytes = Buffer.from(captured.reply, "hex");
  const answer = decodeReply(bytes, captured.call, 1).struct(0);
  if (answer === undefined) throw new Error(`${name} holds no answer`);
  return { answer, bytes };
}

const read = (replies: Replies, name: string): ThriftStruct => replyOf(replies, name).answer;
const rows = (replies: Replies, name: string) =>
  rowsOf(fetchResults(OPERATION, 1).read(read(replies, name)).rowSet, 1_000);

/** The kind, the server's code, the text at the place told, and the first line, of each refusal. */
const REFUSALS: Readonly<Record<string, readonly string[]>> = {
  hive: [
    "a syntax error: query 40000 at <)> ParseException line 2:16 extraneous input ')' expecting EOF near '<EOF>'",
    "no such table: query 10001 at <shop.> SemanticException [Error 10001]: Line 1:14 Table not found 'nope'",
    "no such column: query 10004 at <nope > SemanticException [Error 10004]: Line 2:2 Invalid table alias or column reference 'nope': (possible column names are: id, customer, amount, day, region)",
    "no such function: query 10011 at <> SemanticException [Error 10011]: Invalid function nope",
    "a table that is there: query 40000 at <> Execution Error, return code 40000 from org.apache.hadoop.hive.ql.ddl.DDLTask. AlreadyExistsException(message:Table hive.shop.orders already exists)",
  ],
  impala: [
    "a syntax error: query - at <)> ParseException: Syntax error in line 2:",
    "no such table: query - at <> AnalysisException: Could not resolve table reference: 'shop.nope'",
    "no such column: query - at <> AnalysisException: Could not resolve column/field reference: 'nope'",
    "no such function: query - at <> AnalysisException: default.nope() unknown for database default. Currently this db has 0 functions.",
    "a table that is there: query - at <> AnalysisException: Table already exists: shop.orders",
  ],
  kyuubi: [
    "a syntax error: query PARSE_SYNTAX_ERROR at <)> [PARSE_SYNTAX_ERROR] Syntax error at or near ')': extra input ')'.(line 2, pos 16)",
    "no such table: query TABLE_OR_VIEW_NOT_FOUND at <shop.> [TABLE_OR_VIEW_NOT_FOUND] The table or view `shop`.`nope` cannot be found. Verify the spelling and correctness of the schema and catalog.",
    "no such column: query UNRESOLVED_COLUMN.WITH_SUGGESTION at <nope > [UNRESOLVED_COLUMN.WITH_SUGGESTION] A column or function parameter with name `nope` cannot be resolved. Did you mean one of the following? [`id`, `day`, `amount`, `region`, `customer`].; line 2 pos 2;",
    "no such function: query UNRESOLVED_ROUTINE at <nope(> [UNRESOLVED_ROUTINE] Cannot resolve function `nope` on search path [`system`.`builtin`, `system`.`session`, `spark_catalog`.`default`].; line 1 pos 7",
    "a table that is there: query TABLE_OR_VIEW_ALREADY_EXISTS at <> [TABLE_OR_VIEW_ALREADY_EXISTS] Cannot create table or view `shop`.`orders` because it already exists.",
  ],
};

describe.each(Object.keys(SERVERS))("%s", (name) => {
  const replies = SERVERS[name] as Replies;

  test("ends every message where the scanner of an unframed one ends it", () => {
    for (const each of Object.keys(replies)) {
      const { bytes } = replyOf(replies, each);
      expect(new MessageScanner(bytes.length).feed(bytes)).toBe(bytes.length);
    }
  });

  test("opens a session and names itself", () => {
    const { session, protocol } = openSession("", {}).read(read(replies, "open"));
    expect(session).toEqual(HANDLE);
    expect(protocol).toBe({ hive: 9, impala: 5, kyuubi: 9 }[name] as number);
    const [product, version] = ["product", "version"].map((each) => getInfo(HANDLE, 0).read(read(replies, each)).text);
    expect(productOf(name === "impala" ? "impala" : "hive", product ?? "", version ?? "").description).toBe(
      { hive: "Apache Hive 4.2.1", impala: "Apache Impala 4.5.3-RELEASE", kyuubi: "Spark 3.5.9" }[name] as string,
    );
  });

  test("lists its databases, relations and columns at the places the tree reads", () => {
    const databases = rows(replies, "databases").map(([database]) => database);
    expect(databases).toEqual(expect.arrayContaining(["default", "shop"]));
    const relations = rows(replies, "relations").map((row) => [row[1], row[2], row[3]]);
    expect(relations).toEqual(
      expect.arrayContaining([
        ["shop", "orders", "TABLE"],
        ["shop", "v_orders", "VIEW"],
      ]),
    );
    expect(rows(replies, "columns of a_b").map((row) => [row[1], row[2], row[3], row[5]])).toEqual([
      ["shop", "a_b", "x1", "INT"],
    ]);
    expect(rows(replies, "columns of orders").map((row) => row[3])).toEqual([
      ...["id", "customer", "amount", "day", "region"],
    ]);
  });

  test("answers the values of its types", () => {
    const columns = columnsOf(getResultSetMetadata(OPERATION).read(read(replies, "types: columns")).schema);
    const answer = fetchResults(OPERATION, 100).read(read(replies, "types: rows"));
    const [values, nulls] = rowsOf(answer.rowSet, 100, columns);
    expect(columns.map(({ type }) => type).slice(0, 14)).toEqual([
      ...["boolean", "tinyint", "smallint", "int", "bigint", "float", "double", "decimal(38,18)", "string"],
      // Spark names both of them as its text type.
      ...(name === "kyuubi" ? ["string", "string"] : ["varchar(10)", "char(5)"]),
      ...["binary", "date", "timestamp"],
    ]);
    expect(values?.slice(0, 13)).toEqual([
      ...[true, -128, -32_768, -2_147_483_648, "9223372036854775807", 1.1, "NaN"],
      ...["12345678901234567890.123456789012345678", 'çöğ\n"x"', "vc", "c    ", String.raw`\x00ff80c3a7`],
      "0001-01-01",
    ]);
    expect(nulls).toEqual(columns.map((_, at) => (at === 3 ? 2 : null)));
  });

  test("answers a result without a row", () => {
    const columns = columnsOf(getResultSetMetadata(OPERATION).read(read(replies, "nothing: columns")).schema);
    expect(columns.map(({ name: column, type }) => [column, type])).toEqual([["id", "bigint"]]);
    expect(rowsOf(fetchResults(OPERATION, 100).read(read(replies, "nothing: rows")).rowSet, 100, columns)).toEqual([]);
  });

  test("says how many rows a write wrote, where it does", () => {
    const status = getOperationStatus(OPERATION).read(read(replies, "a write: status"));
    const written =
      name === "impala"
        ? closeImpalaOperation(OPERATION).read(read(replies, "a write: close")).modifiedRows
        : status.modifiedRows;
    expect(written).toBe({ hive: BigInt(2), impala: BigInt(2), kyuubi: undefined }[name] as never);
  });

  test("words its refusals as the package reads them", () => {
    const said = Object.entries(replies)
      .filter(([, { message }]) => message !== undefined)
      .map(([each, { call, statement, message }]) => {
        const reply = read(replies, each);
        const status =
          call === "ExecuteStatement"
            ? executeStatement(HANDLE, "", 1).read(reply).status
            : getOperationStatus(OPERATION).read(reply).failure;
        expect(succeeded(status) && call === "ExecuteStatement").toBe(false);
        expect(status.message).toBe(message as string);
        const { kind, message: words, facts } = serverFailure(status, [], statement);
        const at = facts.position === undefined ? "" : (statement ?? "").slice(facts.position - 1, facts.position + 4);
        return `${each.split(":")[0]}: ${kind} ${facts.engineCode ?? "-"} at <${at}> ${words.split("\n")[0]}`;
      });
    expect(said).toEqual(REFUSALS[name] as string[]);
  });
});
