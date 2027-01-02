/**
 * The rows of a search held against what was asked for. An archive that passes over a filter answers rows that do not
 * fit it, and nothing else in its answer says so.
 *
 * The comparison is lenient where archives read a value in their own way: letters in upper and lower case, accents, the
 * three spellings of a name, the parts of a name in their order, `?` as any number of signs, dates in the old form `1963.07.12`, and a
 * time by the span its digits leave open. So what it calls another value is one by every reading.
 */
import { figureOf, isObject, isRawNumber, type JsonObject, memberOf } from "./answer";
import type { Filter } from "./filters";

/** What a row says of a filter: nothing where it leaves the element out, has it empty, or in no form to compare. */
export type Verdict = "fits" | "other" | "unstated";

/** The values of an element, without the empty ones a list may hold. */
export function valuesOf(element: unknown): readonly unknown[] {
  const value = memberOf(element, "Value");
  const values = Array.isArray(value) ? value : [value];
  return values.filter((each) => each !== undefined && each !== null && each !== "");
}

/** `text` without what archives tell apart in different ways: accents, upper and lower case, blanks at an end. */
const folded = (text: string): string => text.normalize("NFKD").replaceAll(/\p{M}/gu, "").toUpperCase().trim();

const written = (value: unknown): string => (isRawNumber(value) ? value.rawJSON : String(value));

/** The spellings of a name as one text. */
const spelled = (name: unknown): string =>
  isObject(name) ? Object.values(name).map(written).join("=") : written(name);

/**
 * Whether `text` is one of `pattern`, whose `*` stands for any signs. It goes back to the last star alone, so it costs no
 * more than the two lengths times each other.
 */
function matches(pattern: string, text: string): boolean {
  let [inPattern, inText] = [0, 0];
  let star = -1;
  let behindStar = 0;
  while (inText < text.length) {
    const sign = pattern[inPattern];
    if (sign === "*") {
      star = inPattern;
      behindStar = inText;
      inPattern += 1;
    } else if (sign === text[inText]) {
      inPattern += 1;
      inText += 1;
    } else if (star !== -1) {
      behindStar += 1;
      [inPattern, inText] = [star + 1, behindStar];
    } else return false;
  }
  return /^\**$/.test(pattern.slice(inPattern));
}

const DAY = /^\d{8}$/;
const DIGITS_OF_A_TIME = /^(?:\d{2}){1,3}/;

type Compare = (value: unknown) => Verdict;
const verdict = (fits: boolean): Verdict => (fits ? "fits" : "other");

/** What compares one value of a row with `asked`. It is made once for a filter, so no text is folded for each row. */
function comparerOf({ form }: Filter, asked: string): Compare {
  const list = asked.split(",");
  const [from = "", to = from] = asked.split("-");
  const isIn = (first: string, last: string): boolean => (from === "" || last >= from) && (to === "" || first <= to);
  switch (form) {
    case "uids": {
      const uids = new Set(list);
      return (value) => verdict(uids.has(written(value)));
    }
    case "whole":
      return (value) => verdict((figureOf(value) ?? Number(value)) === Number(asked));
    case "code":
    case "codes": {
      const codes = new Set(list.map(folded));
      return (value) => verdict(codes.has(folded(written(value))));
    }
    case "date":
      return (value) => {
        const day = written(value).replaceAll(".", "");
        return DAY.test(day) ? verdict(isIn(day, day)) : "unstated";
      };
    case "time":
      return (value) => {
        const [digits] = DIGITS_OF_A_TIME.exec(written(value).replaceAll(":", "")) ?? [];
        return digits === undefined ? "unstated" : verdict(isIn(digits.padEnd(6, "0"), digits.padEnd(6, "9")));
      };
    case "name": {
      const parts = folded(asked)
        .split(/[*?^\s=]+/)
        .filter((part) => part !== "");
      return (value) => {
        const name = folded(spelled(value));
        let at = 0;
        for (const part of parts) {
          const found = name.indexOf(part, at);
          if (found === -1) return "other";
          at = found + part.length;
        }
        return "fits";
      };
    }
    case "text": {
      // One letter may be several signs once it is folded, so `?` is no count of them.
      const pattern = folded(asked).replaceAll("?", "*");
      return (value) => verdict(matches(pattern, folded(written(value))));
    }
  }
}

/** What says of a row whether it fits `filter` with the value `asked`. One value of several is enough. */
export function checkerOf(filter: Filter, asked: string): (row: JsonObject) => Verdict {
  const compare = comparerOf(filter, asked);
  return (row) => {
    const verdicts = valuesOf(memberOf(row, filter.number)).map(compare);
    if (verdicts.includes("fits")) return "fits";
    return verdicts.length === 0 || verdicts.includes("unstated") ? "unstated" : "other";
  };
}
