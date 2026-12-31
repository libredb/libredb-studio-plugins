/** An answer's text: what is not parsed, and where each value of a part of a result begins and ends. */
import { describe, expect, test } from "bun:test";
import {
  ANSWER_MAX_DEPTH,
  ANSWER_MAX_PARTS,
  itemsOf,
  membersOf,
  NotJson,
  refusesParse,
  type Span,
  valueOf,
} from "../../src/answer";

describe("a parse", () => {
  test("is refused for too many parts and for too deep a nesting", () => {
    expect(refusesParse(`[${"1,".repeat(ANSWER_MAX_PARTS - 1)}1]`)).toBeNull();
    expect(refusesParse(`[${"1,".repeat(ANSWER_MAX_PARTS)}1]`)).toBe("parts");
    expect(refusesParse("[".repeat(ANSWER_MAX_DEPTH))).toBeNull();
    expect(refusesParse('{"a":'.repeat(ANSWER_MAX_DEPTH + 1))).toBe("depth");
    expect(refusesParse(`["${"[,".repeat(ANSWER_MAX_PARTS)}\\"["]`)).toBeNull();
  });
});

const shown = (text: string, { start, end }: Span) => text.slice(start, end);
const items = (text: string) => [...itemsOf(text, valueOf(text))].map((span) => shown(text, span));
const members = (text: string) => [...membersOf(text, valueOf(text))].map(([name, span]) => [name, shown(text, span)]);

describe("the places in a text", () => {
  test("are those of each value as it was written", () => {
    expect(items(' [ 1.50 , "a,]\\"" ,{"b":[1,2]}, null,[] ]\n')).toEqual([
      "1.50",
      '"a,]\\""',
      '{"b":[1,2]}',
      "null",
      "[]",
    ]);
    expect(items("[]")).toEqual([]);
    expect(items("[ ]")).toEqual([]);
    expect(members('{"a" : 1,"b\\n":"\\\\","":{} }')).toEqual([
      ["a", "1"],
      ["b\n", '"\\\\"'],
      ["", "{}"],
    ]);
  });

  test.each(["", " ", "[1", "[1,]", "[,1]", "[1 2]", "[1}", '["a]', "[1]]", "1", "[1]2", '{"a":1}'])(
    "of no list fail: %s",
    (text) => {
      expect(() => items(text)).toThrow(NotJson);
    },
  );

  test.each(["{", '{"a"}', '{"a":}', "{a:1}", '{"a":1,}', '{"a":1 "b":2}', '{"a\n":1}', '{"\\x":1}', "[1]", '{"a":1]'])(
    "of no object fail: %s",
    (text) => {
      expect(() => members(text)).toThrow(NotJson);
    },
  );

  test("agree with a parse over random values", () => {
    let state = 7;
    const below = (count: number): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return Math.floor((state / 2 ** 32) * count);
    };
    const value = (depth: number): unknown => {
      const kind = below(depth > 3 ? 5 : 7);
      if (kind === 5) return Array.from({ length: below(4) }, () => value(depth + 1));
      if (kind === 6)
        return Object.fromEntries(Array.from({ length: below(4) }, (_, at) => [`k"${at}`, value(depth + 1)]));
      return [null, true, below(1_000) / 8, 'a\\"[{,:}]\n', ""][kind];
    };
    for (let nth = 0; nth < 2_000; nth += 1) {
      const list = Array.from({ length: below(5) }, () => value(0));
      const text = JSON.stringify(list, null, below(3));
      expect(items(text).map((each) => JSON.parse(each) as unknown)).toEqual(list);
      const object = Object.fromEntries(list.map((each, at) => [`m${at}`, each]));
      const read = members(JSON.stringify(object, null, below(3)));
      expect(Object.fromEntries(read.map(([name, each]) => [name, JSON.parse(each as string) as unknown]))).toEqual(
        object,
      );
    }
  });
});
