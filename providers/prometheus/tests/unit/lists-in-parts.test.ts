/**
 * The reader of a list of objects whose long lists are read a part at a time (`lists-in-parts.ts`), held against the
 * parser itself: whatever the text, it answers what `JSON.parse` makes of it, or refuses it where `JSON.parse` does.
 */
import { describe, expect, test } from "bun:test";
import { type ItemsTaker, readObjects } from "../../src/lists-in-parts";
import { generatedAnswer } from "../helpers/generated-answers";

/** Keeps what it is handed, and how much of it came at a time. */
class Kept implements ItemsTaker {
  readonly items: unknown[] = [];
  readonly parts: number[] = [];

  add(items: readonly unknown[]): void {
    this.items.push(...items);
    this.parts.push(items.length);
  }
}

const TAKERS = { values: () => new Kept(), histograms: () => new Kept() };

/** What the reader makes of `text`, with every taken list back in its place, or "refused". */
function read(text: string, itemsAtOnce: number): string {
  try {
    const elements = readObjects(text, TAKERS, { text: 0, items: itemsAtOnce });
    return JSON.stringify(elements, (_name, value: unknown) => (value instanceof Kept ? value.items : value));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return "refused";
  }
}

function parsed(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return "refused";
  }
}

describe("readObjects", () => {
  test.each([
    '[{"values":[[1,"2"],[3,"4"]]}]',
    '[{"values":[]}]',
    '[{"values":[ ]}]',
    '[{"values":[1,]}]',
    '[{"values":[,1]}]',
    '[{"values":[1,,2]}]',
    '[{"values":[ ,1]}]',
    '[{"values":[1, ]}]',
    '[{"values":[1}]',
    '[{"values":[[1,"2"}]]}]',
    '[{"values":[1',
    '[{"values":["1',
    '[{"values":[{"a":[1,2]},"],[",3]}]',
    '[{"v\\u0061lues":[1,2]},{"values":[3]}]',
    '[{"values":[1],"values":[2,3]}]',
    '[{"values":[1],"values":null}]',
    '[{"other":[1,2],"values":{"values":[1]}}]',
    '[{"other":"values","more":[1,2]}]',
    '[{"other":"values",[1]}]',
    "[{[1]}]",
    '[["values",[1,2]],{"values":[3]}]',
    '[{"values":[3]},["values",[1,2]]]',
    '[{"a":{"values":[1,2]}},[{"values":[1]}]]',
    '[{"__proto__":[1],"values":[2]}]',
    '[1,"text",null,{"values":[true]}]',
    '[{"values":[1]}{"values":[2]}]',
    '["a\\',
    "[]",
  ])("reads %s as the parser does", (text) => {
    for (const itemsAtOnce of [0, 1, 3, 1000]) expect(read(text, itemsAtOnce)).toBe(parsed(text));
  });

  test("reads generated lists as the parser does, those that are no JSON among them", () => {
    let refused = 0;
    for (let seed = 1; seed <= 4000; seed += 1) {
      const { body } = generatedAnswer(seed);
      const from = body.indexOf("[{");
      if (from === -1) continue;
      // Whatever closes the list, the text goes on behind it: the parser is asked for the same text.
      for (const text of [body.slice(from, body.lastIndexOf("]") + 1), `[${body}]`]) {
        const wanted = parsed(text);
        if (wanted === "refused") refused += 1;
        for (const itemsAtOnce of [0, 40]) expect(read(text, itemsAtOnce)).toBe(wanted);
      }
    }
    expect(refused).toBeGreaterThan(100);
  });

  test("hands a long list over in parts, and a text of up to a mebibyte at once", () => {
    const text = (items: number) => `[{"values":[${Array.from({ length: items }, () => '[1,"2"]').join(",")}]}]`;
    const partsOf = (items: number) => {
      const [element] = readObjects(text(items), TAKERS) as { values: Kept }[];
      return element?.values.parts ?? [];
    };

    expect(partsOf(100_000)).toEqual([100_000]);
    const parts = partsOf(200_000);
    expect(parts.length).toBeGreaterThan(20);
    expect(parts.reduce((total, part) => total + part, 0)).toBe(200_000);
  });
});
