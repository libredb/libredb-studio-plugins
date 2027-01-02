/** The word of an element by its number, and its number by its word, as the standard gives both. */
import { ELEMENT_LINES } from "./elements.generated";

/** An element's number as an archive writes it. */
const NUMBER = /^[0-9A-F]{8}$/;
/** The groups an overlay may have, which share the words of `60xx`. */
const OVERLAY = /^60[0-9A-F]{2}/;

interface Table {
  readonly words: ReadonlyMap<string, string>;
  readonly numbers: ReadonlyMap<string, string>;
}

let table: Table | undefined;

/** The table as two maps, made at its first use. */
function tableOf(): Table {
  if (table !== undefined) return table;
  const pairs = ELEMENT_LINES.split("\n").map((line) => [line.slice(0, 8), line.slice(9)] as const);
  table = { words: new Map(pairs), numbers: new Map(pairs.map(([number, word]) => [word, number])) };
  return table;
}

/** What an element is called: its word, with the number behind it where a group repeats, or the number alone. */
export function nameOf(number: string): string {
  const { words } = tableOf();
  if (!OVERLAY.test(number)) return words.get(number) ?? number;
  const word = words.get(`60xx${number.slice(4)}`);
  return word === undefined ? number : `${word} (${number})`;
}

/** Whether the element has a word, which a private one has not. */
export const hasWord = (number: string): boolean => nameOf(number) !== number;

/** The number of an element by its word or its own number, in capitals, or undefined for no element. */
export function numberOf(name: string): string | undefined {
  const number = name.toUpperCase();
  if (NUMBER.test(number)) return number;
  const found = tableOf().numbers.get(name);
  return found?.startsWith("60xx") === true ? undefined : found;
}
