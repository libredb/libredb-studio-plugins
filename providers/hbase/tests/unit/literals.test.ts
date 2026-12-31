import { describe, expect, test } from "bun:test";
import { readLine, Refused, type Value } from "../../src/literals";

const shown = (value: Value): unknown =>
  value.kind === "list"
    ? value.items.map(shown)
    : value.kind === "text"
      ? value.bytes.toString("latin1")
      : BigInt(value.digits);

function read(text: string) {
  const { name, values, options } = readLine(text);
  return {
    name,
    values: values.map(shown),
    ...(options === undefined
      ? {}
      : { options: Object.fromEntries([...options].map(([key, value]) => [key, shown(value)])) }),
  };
}

function refusal(text: string): string {
  try {
    readLine(text);
  } catch (error) {
    if (error instanceof Refused) return error.message;
    throw error;
  }
  throw new Error(`${text} was read`);
}

describe("a text", () => {
  test("in single quotes escapes a quote and a backslash, and keeps every other one", () => {
    expect(read(String.raw`get 'a\'b\\c\nd\x00'`).values).toEqual([String.raw`a'b\c\nd\x00`]);
  });
  test("in double quotes takes the escapes the shell writes", () => {
    expect(read(String.raw`get "\"\\\#\n\t\r\x00\xfF\x7z"`).values).toEqual(['"\\#\n\t\r\0\xff\x07z']);
    expect(read('get "a # b"').values).toEqual(["a # b"]);
  });
  test("in double quotes refuses another escape and what Ruby would replace", () => {
    for (const each of [String.raw`"\e"`, String.raw`"\x"`, String.raw`"\u0041"`, String.raw`"\101"`]) {
      expect(refusal(`get ${each}`)).toContain("Between double quotes");
    }
    for (const each of ['"#{1}"', '"#$x"', '"#@x"']) expect(refusal(`get ${each}`)).toContain("Studio puts nothing");
  });
  test("is its UTF-8 bytes, and half a character is refused", () => {
    expect(read("get 'é'").values).toEqual(["\xc3\xa9"]);
    expect(refusal("get '\ud800'")).toContain("half of a character");
  });
  test("ends at its quote", () => {
    for (const each of ["'a", '"a', String.raw`'a\'`]) expect(refusal(`get ${each}`)).toContain("does not close");
  });
});

test("a number is whole, of at most 19 digits", () => {
  expect(read("put 9223372036854775807").values).toEqual([BigInt("9223372036854775807")]);
  for (const each of ["12345678901234567890", "1.5", "1_000", "007", "0x10", "1e3"]) {
    expect(refusal(`put ${each}`)).toContain("A number is whole");
  }
  expect(refusal("put -1")).toContain("Write one command");
});

test("options stand in braces or without them, over several lines", () => {
  const options = { LIMIT: BigInt(10), COLUMNS: ["d:a", "e"] };
  expect(read("scan 't', {LIMIT => 10, COLUMNS => ['d:a', 'e']}")).toEqual({ name: "scan", values: ["t"], options });
  expect(read("scan 't', LIMIT => 10, COLUMNS => ['d:a', 'e']").options).toEqual(options);
  expect(read("# a line\nscan 't', # why\n  {\n LIMIT => 10,\n COLUMNS => ['d:a', 'e'] };\n# end").options).toEqual(
    options,
  );
  expect(read("scan 't', {}").options).toEqual({});
  expect(read("scan 't', {COLUMNS => []}").options).toEqual({ COLUMNS: [] });
});

test("a line has at most 1,000 words and marks", () => {
  expect(read(`scan 't'${", 'a'".repeat(499)}`).values).toHaveLength(500);
  expect(refusal(`scan 't'${", 'a'".repeat(500)}`)).toBe("A command has at most 1,000 words and marks.");
});

test("what is no such line is refused", () => {
  for (const text of [
    "",
    "  # only a comment",
    "'scan'",
    "scan 't' 'u'",
    "scan 't',",
    "scan t",
    "scan 't', {LIMIT => 1, LIMIT => 2}",
    "scan 't', {LIMIT => 1}, {LIMIT => 2}",
    "scan 't', {LIMIT => 1}, 'u'",
    "scan 't', {LIMIT => {}}",
    "scan 't', {LIMIT => 1",
    "scan 't', {COLUMNS => ['a' 'b']}",
    "scan 't', {COLUMNS => [['a']]}",
    "scan 't', {'LIMIT' => 1}",
    "scan 't'; scan 'u'",
    "scan 't';;",
    "scan('t')",
    "scan 't' if true",
    "scan `t`",
  ]) {
    expect(refusal(text).length).toBeGreaterThan(5);
  }
});

test("a megabyte of quotes, braces, backslashes or comments is read in linear time", () => {
  const started = performance.now();
  const full = (each: string) => `scan ${each.repeat(1_048_576 / each.length)}`;
  for (const each of ["'", '"', "{", "[", "\\", "'\\", '"\\', "''", "a", "1", "=>", "'a',"]) {
    expect(refusal(full(each)).length).toBeLessThan(200);
  }
  for (const each of ["#", '#"', "#\n", " "]) expect(read(full(each))).toEqual({ name: "scan", values: [] });
  expect(performance.now() - started).toBeLessThan(4_000);
});
