import { describe, expect, test } from "bun:test";
import { jsonListReader } from "@libredb/provider-sdk/net";
import { createEnvelope } from "../../src/envelope";

/** What the envelope of `text` says when it comes cut at the places `cuts`. */
function read(text: string, cuts: readonly number[] = []) {
  const bytes = Buffer.from(text);
  const envelope = createEnvelope();
  let from = 0;
  for (const to of [...cuts, bytes.length]) {
    envelope.take(bytes.subarray(from, to));
    from = to;
  }
  return { head: envelope.head(), whole: envelope.whole(), bytes: envelope.bytes };
}

const TEXTS = [
  '{"schema":{"fields":[{"name":"rows"}]},"rows":[{"f":[{"v":"a]}\\""}]},{"f":[]}],"jobComplete":true}',
  '{"rows" : [ ] , "rows":[1], "z":"\\u00e9 \u20ac"}',
  '{"a":"rows","x":{"rows":[1,2]},"rowsets":[3],"row":[4],"r\\u006fws":[5],"rows":[6,[7]]} ',
  '{"rows":{"a":[1]},"b":[2]}',
  '{"ro\\/ws":[1],"rows":[2]}',
  '{"rows":7,"rows":[{"v":"\\\\"}],"end":{}}',
  '{"jobComplete":false}',
  "[1,2]",
  '{"rows":[{"f":[]}',
  "<html>",
  "",
];

describe("the envelope of an answer", () => {
  test.each(TEXTS)("is what the SDK's list reader finds beside the rows, wherever it is cut: %s", (text) => {
    const reader = jsonListReader("rows", () => []);
    reader.take(Buffer.from(text));
    const whole = read(text);
    expect(whole.whole).toBe(text === "[1,2]" ? text : reader.end());
    expect(whole.head).toBe(reader.head());
    for (let cut = 0; cut <= Buffer.byteLength(text); cut += 1) expect(read(text, [cut])).toEqual(whole);
    expect(
      read(
        text,
        Array.from({ length: Buffer.byteLength(text) }, (_, at) => at),
      ),
    ).toEqual(whole);
  });

  test("holds none of the rows", () => {
    const { bytes, whole } = read(`{"rows":["${"x".repeat(1_000)}"],"a":1}`);
    expect(whole).toBe('{"rows":[],"a":1}');
    expect(bytes).toBe(17);
  });
});
