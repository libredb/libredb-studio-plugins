/**
 * An element of a block as the members of a row. Each value is read from its own text, so a name that stands twice is
 * seen where a parser would keep one of its values without a word, and a number keeps all its digits.
 */
import { staysText } from "@libredb/provider-sdk/calls";
import { isRawNumber, numbersAsTexts } from "@libredb/provider-sdk/values";
import { jsonOf } from "./answer";
import { DgraphError, notDgraph } from "./errors";
import { shownSentence } from "./shown";

/** The most nodes Dgraph gives to an ordered list without a `first`. */
export const MOST_ORDERED = 1_000;
const MAX_NAME = 100;

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;

/** A member as it stands in the text of an element. */
interface Written {
  readonly name: string;
  readonly text: string;
  /** How many members the objects in it have together. */
  readonly inner: number;
}

export interface Member {
  readonly name: string;
  readonly value: unknown;
  /** Its own text, where the value shows a number as a text. */
  readonly text?: string;
  /** Whether it is a list or an object that is shown as its text, for the many parts the row has. */
  readonly isText: boolean;
}

export interface Row {
  readonly members: readonly Member[];
  /** Whether a list in it has as many nodes as Dgraph gives to an ordered one, or a count says so. */
  readonly hasThousand: boolean;
}

/** The place of the last sign of the string that opens at `start`. */
function endOfString(text: string, start: number): number {
  for (let at = start + 1; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === BACKSLASH) at += 1;
    else if (code === QUOTE) return at;
  }
  return text.length;
}

/** The members of the object `text` is, in their order, also where two have one name. */
function membersOf(text: string): readonly Written[] {
  const members: Written[] = [];
  let depth = 0;
  let name: string | undefined;
  let from = 0;
  let inner = 0;
  const end = (at: number, isLast: boolean): void => {
    if (name !== undefined) members.push({ name, text: text.slice(from, at), inner });
    else if (!isLast || members.length > 0 || text.slice(from, at).trim() !== "") throw notDgraph();
    [name, from, inner] = [undefined, at + 1, 0];
  };
  for (let at = 0; at < text.length; at += 1) {
    switch (text.charCodeAt(at)) {
      case QUOTE:
        at = endOfString(text, at);
        break;
      case OBJECT_OPENS:
      case LIST_OPENS:
        depth += 1;
        if (depth === 1) from = at + 1;
        break;
      case OBJECT_CLOSES:
      case LIST_CLOSES:
        if (depth === 1) end(at, true);
        depth -= 1;
        break;
      case COMMA:
        if (depth === 1) end(at, false);
        break;
      case COLON:
        if (depth > 1) inner += 1;
        else {
          if (name !== undefined) throw notDgraph();
          name = jsonOf(text.slice(from, at)) as string;
          from = at + 1;
        }
    }
  }
  if (text.charCodeAt(0) !== OBJECT_OPENS || depth !== 0) throw notDgraph();
  return members;
}

/** What a text of the answer goes through before a sentence repeats it. */
type Filter = (text: string) => string;

const twice = (said: string, filtered: Filter): DgraphError => {
  const name = filtered(said);
  const shown = shownSentence(name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}...` : name);
  return new DgraphError(
    "database",
    `The answer holds the name "${shown}" twice in one node, with two values. Give one of them another name with an alias.`,
  );
};

/** Keeps in `known` that `name` has the value `text`, and refuses another value it has there. */
function keep(known: Map<string, string>, name: string, text: string, filtered: Filter): void {
  const before = known.get(name);
  if (before !== undefined && before !== text) throw twice(name, filtered);
  known.set(name, text);
}

/** Refuses an object anywhere in the JSON `text` that has one name with two values. */
function refuseTwoValues(text: string, filtered: Filter): void {
  interface Level {
    readonly known: Map<string, string>;
    name: string | undefined;
    from: number;
  }
  const levels: Level[] = [];
  const end = (at: number): void => {
    const level = levels.at(-1);
    if (level === undefined) return;
    if (level.name !== undefined) keep(level.known, level.name, text.slice(level.from, at), filtered);
    [level.name, level.from] = [undefined, at + 1];
  };
  for (let at = 0; at < text.length; at += 1) {
    switch (text.charCodeAt(at)) {
      case QUOTE:
        at = endOfString(text, at);
        break;
      case OBJECT_OPENS:
      case LIST_OPENS:
        levels.push({ known: new Map(), name: undefined, from: at + 1 });
        break;
      case OBJECT_CLOSES:
      case LIST_CLOSES:
        end(at);
        levels.pop();
        break;
      case COMMA:
        end(at);
        break;
      case COLON: {
        const level = levels.at(-1) as Level;
        [level.name, level.from] = [jsonOf(text.slice(level.from, at)) as string, at + 1];
      }
    }
  }
}

const isNested = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !isRawNumber(value);

/** Whether an object of one member, which is how Dgraph gives a count, says a thousand under a name of `counts`. */
const countsThousand = (name: string | undefined, value: unknown, counts: readonly string[]): boolean =>
  value === MOST_ORDERED && name !== undefined && counts.includes(name);

/**
 * How many members the objects in `value` have together, and whether one of its lists has a thousand nodes or a count
 * says so.
 */
function lookInto(
  value: object,
  counts: readonly string[],
): { readonly members: number; readonly hasThousand: boolean } {
  let members = 0;
  let hasThousand = false;
  const left: object[] = [value];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const held: readonly unknown[] = Object.values(next);
    if (Array.isArray(next)) hasThousand ||= next.length === MOST_ORDERED && isNested(next[0]);
    else {
      members += held.length;
      hasThousand ||= held.length === 1 && countsThousand(Object.keys(next)[0], held[0], counts);
    }
    for (const each of held) if (isNested(each)) left.push(each);
  }
  return { members, hasThousand };
}

/** The row of `text`, an element of a block, in whose query `count(uid)` answers under the names `counts`. */
export function rowOf(text: string, counts: readonly string[], filtered: Filter): Row {
  const written = membersOf(text);
  const known = new Map<string, string>();
  for (const { name, text: value } of written) keep(known, name, value, filtered);
  const each = known.size === written.length ? written : [...new Map(written.map((one) => [one.name, one])).values()];
  const nested = new Set(each.filter(({ text: value }) => /^\s*[[{]/.test(value)));
  const keepsText = staysText([...nested].map(({ text: value }) => value));
  let hasThousand = false;
  const members = each.map((member): Member => {
    const { name, inner } = member;
    if (keepsText && nested.has(member)) return { name, value: member.text, isText: true };
    const read = jsonOf(member.text);
    if (isNested(read) && inner > 0) {
      const held = lookInto(read, counts);
      if (held.members !== inner) refuseTwoValues(member.text, filtered);
      hasThousand ||= held.hasThousand;
    }
    const value = numbersAsTexts(read);
    const shown = { name, value, isText: false };
    return isNested(read) && value !== read ? Object.assign(shown, { text: member.text }) : shown;
  });
  const [first] = members;
  const isCounted = members.length === 1 && countsThousand(first?.name, first?.value, counts);
  return { members, hasThousand: hasThousand || isCounted };
}
