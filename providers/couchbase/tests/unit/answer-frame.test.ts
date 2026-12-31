/** What stands around the rows of an answer, read without a value made of them. */
import { expect, test } from "bun:test";
import { createAnswerFrame, firstElementEnd } from "../../src/answer-frame";

const ROWS: readonly (readonly [string, number])[] = [
  ["", 0],
  [" \n ", 0],
  ["{}", 1],
  [" 1 ", 1],
  ['"a,]b"', 1],
  ['{"a":[1,{"b":"]}\\\\\\""}]},\n[[],[1,2]],null', 3],
];

test("is the object with an empty list, and counts the rows, wherever the bytes are cut", () => {
  const head = '{"requestID":"[r]","signature":{"results":["a"]},"list":[1,[2]],"results" : [';
  const tail = '],"warnings":[{"code":1,"msg":"€ [,"}],"status":"success"}';
  for (const [rows, count] of ROWS) {
    const bytes = Buffer.from(`${head}${rows}${tail}\n`);
    for (let size = 1; size <= bytes.length; size += 1) {
      const frame = createAnswerFrame();
      for (let at = 0; at < bytes.length; at += size) frame.take(bytes.subarray(at, at + size));
      expect(frame.rows).toBe(count);
      expect(JSON.parse(frame.end()!)).toEqual(JSON.parse(`${head}${tail}`));
      expect(frame.rest).toBe(Buffer.byteLength(`${head}${tail}\n`));
    }
  }
});

test("keeps nothing of the parts it was given, whose memory their rows took", () => {
  const frame = createAnswerFrame();
  const head = Buffer.from('{"results":[{"a":1},');
  frame.take(head);
  head.fill(0);
  frame.take(Buffer.from('{"a":2}],"status":"success"}'));
  expect(JSON.parse(frame.end()!)).toEqual({ results: [], status: "success" });
});

test("has no end before the object closed", () => {
  const text = '{"results":[{"a":1}],"status":"success"}';
  for (let at = 0; at < text.length; at += 1) {
    const frame = createAnswerFrame();
    frame.take(Buffer.from(text.slice(0, at)));
    expect(frame.end()).toBeNull();
  }
});

test("an answer without rows is kept as it is", () => {
  const frame = createAnswerFrame();
  const text = '{"errors":[{"code":1}],"status":"fatal"}';
  frame.take(Buffer.from(text));
  expect(frame.end()).toBe(text);
});

test("the first element of a list ends at its comma or at the list's bracket", () => {
  for (const [text, end] of [
    ["[1,2]", 2],
    ["[1]", 2],
    ["[]", 1],
    ['["a,\\"]",2]', 8],
    ['[{"a":[1,2],"b":3},4]', 18],
    ["[1", 2],
  ] as const) {
    expect(firstElementEnd(text)).toBe(end);
  }
});
