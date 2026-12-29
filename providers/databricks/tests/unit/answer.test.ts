/** What an answer may cost before it is parsed: its parts and its nesting, counted outside its strings. */
import { expect, test } from "bun:test";
import { ANSWER_MAX_PARTS, refusesParse } from "../../src/answer";

test("an answer within the bounds is parsed, whatever its strings hold", () => {
  expect(refusesParse('{"Items":[{"a":{"S":"x"}}]}')).toBeNull();
  expect(refusesParse(`{"a":"${"[{,".repeat(ANSWER_MAX_PARTS)}"}`)).toBeNull();
  expect(refusesParse(`{"a":"\\"${"[".repeat(300)}\\\\"}`)).toBeNull();
  expect(refusesParse(`["${"[".repeat(300)}`)).toBeNull();
  expect(refusesParse(`${"[".repeat(200)}${"]".repeat(200)}`)).toBeNull();
});

test("one nested deeper, or of more parts, is not", () => {
  expect(refusesParse(`${"[".repeat(201)}${"]".repeat(201)}`)).toBe("depth");
  expect(refusesParse(`[${"1,".repeat(ANSWER_MAX_PARTS - 1)}1]`)).toBeNull();
  expect(refusesParse(`[${"1,".repeat(ANSWER_MAX_PARTS)}1]`)).toBe("parts");
});
