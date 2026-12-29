import { describe, expect, test } from "bun:test";
import { HBASE_COMMANDS, LEFT_OUT, OPTIONS_LEFT_OUT, readCommand } from "../../src/command";

function read(text: string) {
  const command = readCommand(text);
  if ("refusal" in command) throw new Error(command.refusal);
  return command;
}
function range(text: string) {
  const command = read(text);
  if (command.name !== "scan" && command.name !== "get") throw new Error("expected a read");
  const { start, stop, columns, ...rest } = command.range;
  return {
    start: start.toString("latin1"),
    stop: stop?.toString("latin1"),
    columns: columns.map(({ family, qualifier }) => [family.toString("latin1"), qualifier?.toString("latin1")]),
    ...rest,
  };
}
function refusal(text: string): string {
  const command = readCommand(text);
  if (!("refusal" in command)) throw new Error("the text was read");
  return command.refusal;
}

describe("scan", () => {
  test("of a whole table has no bound", () => {
    expect(read("scan 'shop:orders'")).toMatchObject({ name: "scan", table: "shop:orders", writes: false });
    expect(range("scan 't'")).toEqual({
      start: "",
      stop: undefined,
      columns: [],
      versions: 1,
      time: undefined,
      most: undefined,
    });
  });
  test("takes its options", () => {
    expect(
      range(
        `scan 't', {STARTROW => "\\x00a", STOPROW => 'b', LIMIT => 7, COLUMNS => ['d', 'd:q', 'd:', "e:\\xFF:x"], VERSIONS => 3, TIMERANGE => [5, 9223372036854775807]}`,
      ),
    ).toEqual({
      start: "\0a",
      stop: "b",
      columns: [
        ["d", undefined],
        ["d", "q"],
        ["d", ""],
        ["e", "\xff:x"],
      ],
      versions: 3,
      time: ["5", "9223372036854775807"],
      most: 7,
    });
    expect(range("scan 't', COLUMN => 'd:a', TIMESTAMP => 9223372036854775806").time).toEqual([
      "9223372036854775806",
      "9223372036854775807",
    ]);
  });
  test("of a prefix ends at the row behind it", () => {
    expect(range(`scan 't', {ROWPREFIXFILTER => "a\\xFF"}`)).toMatchObject({ start: "a\xff", stop: "b" });
    expect(range(`scan 't', {ROWPREFIXFILTER => "\\xFF"}`)).toMatchObject({ start: "\xff", stop: undefined });
    expect(range(`scan 't', {ROWPREFIXFILTER => '', LIMIT => 1}`)).toMatchObject({ start: "", stop: undefined });
    expect(range(`scan 't', {STARTROW => '', STOPROW => ''}`)).toMatchObject({ start: "", stop: undefined });
  });
});

test("the default namespace is left out of a name", () => {
  expect(read("describe 'default:orders'")).toMatchObject({ table: "orders" });
  expect(read("desc 'shop:o.r-d_1'")).toMatchObject({ name: "describe", table: "shop:o.r-d_1" });
});

describe("get", () => {
  test("is the range of one row", () => {
    expect(range(`get 't', "a\\x00"`)).toMatchObject({ start: "a\0", stop: "a\0\0", most: undefined, versions: 1 });
  });
  test("takes its columns as words, as a list and in its options", () => {
    const columns = [
      ["d", "a"],
      ["e", undefined],
    ];
    expect(range("get 't', 'r', 'd:a', 'e'").columns).toEqual(columns);
    expect(range("get 't', 'r', ['d:a', 'e']").columns).toEqual(columns);
    expect(range("get 't', 'r', {COLUMN => ['d:a', 'e'], VERSIONS => 2}")).toMatchObject({ columns, versions: 2 });
  });
});

test("put and deleteall say what they write", () => {
  const { row, column, value, ...put } = read(
    `put 't', "\\x00/*,%?", 'd:q', 'it\\'s', 9223372036854775806`,
  ) as never as {
    row: Buffer;
    column: { family: Buffer; qualifier: Buffer };
    value: Buffer;
  };
  expect(put).toEqual({ name: "put", table: "t", timestamp: "9223372036854775806", writes: true } as never);
  expect([row, column.family, column.qualifier, value].map((each) => each.toString("latin1"))).toEqual([
    "\0/*,%?",
    "d",
    "q",
    "it's",
  ]);
  expect(read("put 't', 'r', 'd:', ''")).toMatchObject({ name: "put", timestamp: undefined });
  expect(read("deleteall 't', 'r'")).toMatchObject({ name: "deleteall", column: undefined, writes: true });
  expect(read("deleteall 't', 'r', 'd'")).toMatchObject({ column: { qualifier: undefined } });
  expect(read("deleteall 't', 'r', 'd:'")).toMatchObject({ column: { qualifier: Buffer.alloc(0) } });
});

test("lists and namespaces", () => {
  expect(read("list")).toEqual({ name: "list", writes: false });
  expect(read("list_namespace;")).toEqual({ name: "list_namespace", writes: false });
  expect(read("list_namespace_tables 'shop'")).toMatchObject({ namespace: "shop" });
});

/** A word no refusal may repeat. */
const MARK = "MarkedWord";
const long = "r".repeat(32_768);
const many = Array.from({ length: 101 }, (_, at) => `'d:${at}'`).join(", ");

const REFUSED: readonly (readonly [text: string, says: string])[] = [
  [`${MARK} 't'`, "It takes scan, get, put, deleteall, list"],
  [`constructor '${MARK}'`, "It takes scan"],
  [`SCAN '${MARK}'`, "It takes scan"],
  [`scan ${MARK}`, "stand between quotes"],
  [`scan '${MARK}', '${MARK}'`, "Write scan"],
  ["scan", "Write scan"],
  [`scan '${MARK}:${MARK}:x'`, "no name a table"],
  [`scan '${MARK}/'`, "no name a table"],
  ["scan '-t'", "no name a table"],
  [`scan "t\\x00"`, "no name a table"],
  ["scan 'hbase:meta'", "reads no rows of hbase:meta"],
  [`get 't', '${MARK.padEnd(2_501, "x")}'`, "A get takes a row of up to 2,500 bytes"],
  [`get 'hbase:meta', '${MARK}'`, "reads no rows of hbase:meta"],
  [`scan 't', {${MARK} => 1}`, "scan takes the options LIMIT"],
  [`get 't', 'r', {LIMIT => 1}`, "get takes the options COLUMN"],
  [`list '${MARK}'`, "takes no pattern"],
  [`list_namespace '${MARK}'`, "takes no pattern"],
  [`list {LIMIT => 1}`, "takes no options"],
  ["list_namespace_tables", "Write list_namespace_tables"],
  [`list_namespace_tables '${MARK}:'`, "no name a namespace"],
  ["describe", "Write describe"],
  [`describe '${MARK}', '${MARK}'`, "Write describe"],
  [`scan 't', {LIMIT => 0}`, "LIMIT is 1 to"],
  [`scan 't', {LIMIT => '${MARK}'}`, "LIMIT is 1 to"],
  [`scan 't', {LIMIT => 2147483648}`, "LIMIT is 1 to"],
  [`scan 't', {VERSIONS => 101}`, "VERSIONS is 1 to 100"],
  [`scan 't', {VERSIONS => 0}`, "VERSIONS is 1 to 100"],
  [`scan 't', {STARTROW => 5}`, "stand between quotes"],
  [`scan 't', {STARTROW => '${long}'}`, "at most 32,767 bytes"],
  [`scan 't', {ROWPREFIXFILTER => '${MARK}', STARTROW => 'a'}`, "without STARTROW"],
  [`scan 't', {ROWPREFIXFILTER => '${MARK}', STOPROW => 'a'}`, "without STARTROW"],
  [`scan 't', {TIMERANGE => [1]}`, "TIMERANGE is written"],
  [`scan 't', {TIMERANGE => 1}`, "TIMERANGE is written"],
  [`scan 't', {TIMERANGE => [2, 2]}`, "begins before it ends"],
  [`scan 't', {TIMERANGE => ['${MARK}', 2]}`, "A time stamp is"],
  [`scan 't', {TIMESTAMP => 9223372036854775807}`, "A time stamp is"],
  [`scan 't', {TIMESTAMP => 1, TIMERANGE => [1, 2]}`, "do not go together"],
  [`scan 't', {COLUMN => 'd', COLUMNS => 'd'}`, "do not go together"],
  [`scan 't', {COLUMNS => []}`, "at least one"],
  [`scan 't', {COLUMNS => [${many}]}`, "at most 100 columns"],
  [`scan 't', {COLUMN => ':${MARK}'}`, "begins with its family"],
  [`scan 't', {COLUMN => "\\xFF:${MARK}"}`, "is plain text"],
  [`scan 't', {COLUMN => 'd:${MARK}:toInt'}`, "A converter"],
  [`scan 't', {COLUMN => 'd:${MARK}:c(org.x).y'}`, "A converter"],
  [`get 't'`, "Write get"],
  [`get 't', ''`, "at least one byte"],
  [`get 't', '${long}'`, "at most 32,767 bytes"],
  [`get 't', 'r', '${MARK}:a', {VERSIONS => 1}`, "as words or in its options"],
  [`get 't', 'r', ['d:a'], 'd:b'`, "Write get"],
  [`put 't', 'r', 'd:q'`, "Write put"],
  [`put 't', 'r', 'd:q', '${MARK}', 1, 2`, "Write put"],
  [`put 't', 'r', 'd', '${MARK}'`, "A put names its column"],
  [`put 't', 'r', 'd:q', 5`, "stand between quotes"],
  [`put 't', 'r', 'd:q', '${MARK}', 9223372036854775807`, "A time stamp is"],
  [`put 't', 'r', 'd:q', '${MARK}', {TIMESTAMP => 1}`, "put takes no options"],
  [`put 'hbase:meta', '${MARK}', 'info:q', 'v'`, "namespace hbase"],
  [`deleteall 'hbase:${MARK}', 'r'`, "namespace hbase"],
  [`deleteall 't', ''`, "at least one byte"],
  [`deleteall 't'`, "Write deleteall"],
  [`deleteall 't', 'r', ':${MARK}'`, "begins with its family"],
  [`deleteall 't', 'r', 'd:q', 1`, "no time stamp"],
  [`deleteall 't', {ROWPREFIXFILTER => '${MARK}'}`, "deleteall takes no options"],
  [`put 't', 'r', 'd:q', '${"v".repeat(1_048_576)}'`, "larger than 1 MiB"],
];

test("what cannot be sent is refused before it, and no refusal repeats the text", () => {
  for (const [text, says] of REFUSED) {
    const sentence = refusal(text);
    expect(sentence).toContain(says);
    expect(sentence).toEndWith("Nothing was sent.");
    expect(sentence).not.toContain(MARK);
  }
});

test("a command and an option of the shell that are left out say why", () => {
  for (const [name, why] of Object.entries(LEFT_OUT)) {
    expect(refusal(`${name} '${MARK}', 'r'`)).toBe(`${why} Nothing was sent.`);
  }
  for (const [option, why] of Object.entries(OPTIONS_LEFT_OUT)) {
    for (const text of [`scan 't', {${option} => '${MARK}'}`, `get 't', 'r', {${option} => 1}`]) {
      expect(refusal(text)).toBe(`${why} Nothing was sent.`);
    }
  }
  expect(refusal("delete 't', 'r', 'd:q'")).toContain("an older value shows again");
  for (const name of Object.keys(HBASE_COMMANDS)) expect(LEFT_OUT).not.toHaveProperty(name);
});

test("lines of the shell's own help are read", () => {
  for (const line of [
    "scan 'hbase:namespace', {COLUMNS => 'info:regioninfo'}",
    "scan 'ns1:t1', {COLUMNS => ['c1', 'c2'], LIMIT => 10, STARTROW => 'xyz'}",
    "scan 't1', {COLUMNS => 'c1', TIMERANGE => [1303668804000, 1303668904000]}",
    "scan 't1', {ROWPREFIXFILTER => 'row2'}",
    "get 't1', 'r1', {TIMERANGE => [1, 2]}",
    "get 't1', 'r1', {COLUMN => ['c1', 'c2', 'c3']}",
    "get 't1', 'r1', {COLUMN => 'c1', TIMERANGE => [1, 2], VERSIONS => 4}",
    "get 't1', 'r1', 'c1', 'c2'",
    "get 't1', 'r1', ['c1', 'c2']",
    "put 'ns1:t1', 'r1', 'c1:a', 'value'",
    "put 't1', 'r1', 'c1:a', 'value', 1303668804000",
    "deleteall 'ns1:t1', 'r1', 'c1'",
    "list_namespace_tables 'ns1'",
    "describe 'ns1:t1'",
  ]) {
    expect(readCommand(line)).not.toHaveProperty("refusal");
  }
});
