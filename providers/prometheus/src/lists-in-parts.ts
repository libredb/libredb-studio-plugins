/**
 * A JSON list of objects read with the long lists of its objects taken away a part at a time, for an object whose list
 * is the whole answer: one series may hold a million samples, 32 MiB of text, and what a parser makes of these at once
 * takes ten times that.
 *
 * Nothing here knows what the lists hold. It finds where their items end, which takes no more than counting brackets
 * outside strings, and `JSON.parse` reads every part of the text, so it alone says what is JSON: a text is refused here
 * where it would be refused whole.
 */

/** Takes the items of one list as they were read, in their order; nothing else of them is kept. */
export interface ItemsTaker {
  add(items: readonly unknown[]): void;
}

/** What makes the taker of an object's list, by the name of its member. A list of another name stays as it is. */
export type ItemsTakers = Readonly<Record<string, () => ItemsTaker>>;

/** Up to how many characters a text is parsed whole, and about how many of a longer one's list are parsed at once. */
export interface ParsedAtOnce {
  readonly text: number;
  readonly items: number;
}

const PARSED_AT_ONCE: ParsedAtOnce = { text: 1_048_576, items: 65_536 };

const QUOTE = 0x22;
const COMMA = 0x2c;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

/** How deep a list of an object stands: in the object, and in the list around it. */
const IN_OBJECT = 2;

/**
 * The elements of the list `text`, with a taker in the place of each list that `takers` names.
 *
 * @throws {SyntaxError} Where the text is no JSON.
 */
export function readObjects(text: string, takers: ItemsTakers, atOnce: ParsedAtOnce = PARSED_AT_ONCE): unknown[] {
  if (text.length <= atOnce.text) return giveItems(JSON.parse(text) as unknown[], takers);
  const taken: ItemsTaker[] = [];
  /** The text without the lists that were taken: a list of one number is there, its taker's place in `taken`. */
  let rest = "";
  let restFrom = 0;
  let depth = 0;
  let inObject = false;
  /** Where the last string among an object's members began and ended: before a list it is the member's name. */
  let nameFrom = 0;
  let nameTo = 0;
  for (let at = 0; at < text.length; at += 1) {
    switch (text.charCodeAt(at)) {
      case QUOTE: {
        const end = stringEnd(text, at);
        if (depth === IN_OBJECT) [nameFrom, nameTo] = [at, end];
        at = end - 1;
        break;
      }
      case OBJECT_OPENS:
        if (depth === IN_OBJECT - 1) inObject = true;
        depth += 1;
        break;
      case LIST_OPENS: {
        const name = depth === IN_OBJECT && inObject ? memberName(text.slice(nameFrom, nameTo)) : undefined;
        if (name === undefined || !Object.hasOwn(takers, name)) {
          if (depth === IN_OBJECT - 1) inObject = false;
          depth += 1;
          break;
        }
        const taker = takers[name]();
        rest += `${text.slice(restFrom, at + 1)}${taken.length}`;
        taken.push(taker);
        restFrom = takeItems(text, at + 1, taker, atOnce.items);
        // The bracket that ends the list stays in the rest, where the parser holds it to its kind.
        at = restFrom;
        break;
      }
      case LIST_CLOSES:
      case OBJECT_CLOSES:
        depth -= 1;
        break;
      default:
    }
  }
  const elements = JSON.parse(rest + text.slice(restFrom)) as unknown[];
  return replaceLists(elements, takers, (list) => taken[list[0] as number]);
}

/** `elements`, which were parsed already, with a taker that has its items in the place of each list `takers` names. */
export function giveItems(elements: unknown[], takers: ItemsTakers): unknown[] {
  return replaceLists(elements, takers, (list, name) => {
    const taker = takers[name]();
    taker.add(list);
    return taker;
  });
}

function replaceLists(
  elements: unknown[],
  takers: ItemsTakers,
  replacement: (list: readonly unknown[], name: string) => ItemsTaker,
): unknown[] {
  for (const element of elements) {
    if (typeof element !== "object" || element === null || Array.isArray(element)) continue;
    const members = element as Record<string, unknown>;
    for (const name of Object.keys(takers)) {
      const list = Object.hasOwn(members, name) ? members[name] : undefined;
      if (Array.isArray(list)) members[name] = replacement(list, name);
    }
  }
  return elements;
}

/** The name a member's text spells, or undefined where nothing stands before the list. */
function memberName(text: string): string | undefined {
  return text === "" ? undefined : (JSON.parse(text) as string);
}

/** Hands `taker` the items of the list that opened before `from`, a part at a time, and answers where its bracket is. */
function takeItems(text: string, from: number, taker: ItemsTaker, itemsAtOnce: number): number {
  let start = from;
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    switch (text.charCodeAt(at)) {
      case QUOTE:
        at = stringEnd(text, at) - 1;
        break;
      case LIST_OPENS:
      case OBJECT_OPENS:
        depth += 1;
        break;
      case LIST_CLOSES:
      case OBJECT_CLOSES:
        if (depth === 0) {
          taker.add(itemsOf(text.slice(start, at), start === from));
          return at;
        }
        depth -= 1;
        break;
      case COMMA:
        if (depth === 0 && at - start >= itemsAtOnce) {
          taker.add(itemsOf(text.slice(start, at), false));
          start = at + 1;
        }
        break;
      default:
    }
  }
  throw new SyntaxError("A list of the JSON text has no end.");
}

/** The items of one part of a list, which only the whole list may have none of: a comma stands beside any other. */
function itemsOf(text: string, mayBeEmpty: boolean): readonly unknown[] {
  const items = JSON.parse(`[${text}]`) as unknown[];
  if (items.length === 0 && !mayBeEmpty) throw new SyntaxError("A comma of the JSON text has no item beside it.");
  return items;
}

/** Where the string that opens at `at` has ended. */
function stringEnd(text: string, at: number): number {
  for (let next = at + 1; next < text.length; next += 1) {
    const character = text.charCodeAt(next);
    if (character === QUOTE) return next + 1;
    if (character === BACKSLASH) next += 1;
  }
  throw new SyntaxError("A string of the JSON text has no end.");
}
