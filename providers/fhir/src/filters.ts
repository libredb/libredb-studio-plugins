/**
 * The check of a search before it is sent, by the server's own description. The standard lets a server pass over what it
 * does not support, and a filter that is passed over answers records nobody asked for. So every name has to be one the
 * server states, every modifier one of its filter's type, and every value one that says something.
 *
 * The table of modifiers follows the search pages of FHIR 4.0.1 to 5.0.0 (hl7.org/fhir/search.html), whose content is
 * under CC0.
 */
import { type Description, type Kind, OF_THE_ANSWER } from "./description";
import { notSent } from "./errors";
import { shownName } from "./shown";

export type Pair = readonly [name: string, value: string];

/** What is refused by its name: each is taken without a word where a server does not support it. */
const PASSED_OVER = [
  "_text",
  "_content",
  "_filter",
  "_query",
  "_contained",
  "_containedType",
  "_type",
  "_offset",
  "_page",
  "_format",
  "_pretty",
];
const PLACE = "_getpages";

const MODIFIERS: Readonly<Record<string, readonly string[]>> = {
  string: ["exact", "contains"],
  token: ["text", "not", "above", "below", "in", "not-in", "of-type"],
  reference: ["identifier", "above", "below"],
  uri: ["above", "below"],
};
/** What each type takes beside its own. */
const MISSING = "missing";

const MAX_DEEP = 5;
/** The longest name another one is compared with. */
const MAX_COMPARED = 64;
const MAX_COUNT = 1_000_000;

const ONCE: readonly string[] = ["_count", "_summary", "_total", "_elements", "_sort"];
const INCLUDES = /^_(?:rev)?include(?::iterate)?$/;
const WORDS: Readonly<Record<string, readonly string[]>> = {
  _summary: ["true", "text", "data", "false", "count"],
  _total: ["none", "estimate", "accurate"],
};
/** A comparison that begins or ends with a span of days, which has to name the day. */
const PART_OF_A_DATE = /(?:^|\$)\s*(ge|le)\d{4}(?:-\d{2})?\s*(?:$|\$)/;

/** Whether `name` says what the answer holds, and not which records. */
export const isOfTheAnswer = (name: string): boolean => OF_THE_ANSWER.includes(name) || INCLUDES.test(name);

/** How many letters have to be changed, added or left out to make `from` of `to`. */
function distance(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, at) => at);
  for (let left = 1; left <= from.length; left += 1) {
    const next = [left];
    for (let right = 1; right <= to.length; right += 1) {
      const changed = (row[right - 1] as number) + (from[left - 1] === to[right - 1] ? 0 : 1);
      next.push(Math.min(changed, (row[right] as number) + 1, (next[right - 1] as number) + 1));
    }
    row = next;
  }
  return row[to.length] as number;
}

/** A filter of `kind` that is written nearly as `name` is. */
function nearest(name: string, kind: Kind): string | undefined {
  if (name.length > MAX_COMPARED) return undefined;
  const near = [...kind.all.keys()].map((each) => [distance(name, each), each] as const);
  return near.filter(([far]) => far <= 2).toSorted(([left], [right]) => left - right)[0]?.[1];
}

/** `value` at its commas, where one behind a backslash is a character of the value. */
const alternatives = (value: string): readonly string[] => value.split(/(?<!\\)(?:\\\\)*,/);

const list = (words: readonly string[]): string =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** A kind by its name; `some` stands for one that only the server can tell, and has the filters of every kind. */
interface At {
  readonly name: string;
  readonly kind: Kind | "some";
}

/** What a name leads to: the filter at its end. */
interface End {
  /** The filter without its modifier. */
  readonly base: string;
  readonly modifier: string | undefined;
  /** The types it may have, or undefined where the server states none. */
  readonly types: readonly string[] | undefined;
}

export interface Checked {
  /** Whether the server states no filter of the kind, so their names were not checked. */
  readonly isUnchecked: boolean;
}

/** Refuses a search that the server could answer with other records than it asks for. */
export function checkFilters(kindName: string, pairs: readonly Pair[], { kinds }: Description): Checked {
  const kindOf = (name: string): Kind => {
    const kind = kinds.get(name);
    if (kind === undefined) throw notSent(`This server states no kind "${shownName(name)}". See the tree.`);
    return kind;
  };

  /** The types of the filter `base`, or undefined where its kind states none at all. */
  function typesOf({ name, kind }: At, base: string): readonly string[] | undefined {
    if (kind === "some") {
      const types = [...kinds.values()].flatMap(({ all }) => all.get(base) ?? []);
      if (types.length > 0) return [...new Set(types)];
      throw notSent(`No kind of record has a filter ${shownName(base)} on this server.`);
    }
    const type = kind.all.get(base);
    if (type !== undefined) return [type];
    if (kind.filters.size === 0) return undefined;
    const near = nearest(base, kind);
    const meant = near === undefined ? "" : ` Did you mean ${near}?`;
    throw notSent(`${name} has no filter ${shownName(base)} on this server.${meant}`);
  }

  function refuseNonReference(types: readonly string[] | undefined, base: string): void {
    if (types !== undefined && !types.includes("reference")) {
      throw notSent(`${shownName(base)} does not lead to another record, so no filter of one can stand behind it.`);
    }
  }

  function endOf(at: At, name: string, deep = 0): End {
    if (deep > MAX_DEEP) throw notSent(`A filter leads over at most ${MAX_DEEP} records.`);
    if (name === "_has" || name.startsWith("_has:")) {
      const [, other = "", reference = "", rest] = /^_has:([^:]+):([^:]+):(.+)$/.exec(name) ?? [];
      if (rest === undefined) throw notSent("Write _has as _has:Observation:patient:code=...");
      const from = { name: other, kind: kindOf(other) };
      refuseNonReference(typesOf(from, reference), reference);
      return endOf(from, rest, deep + 1);
    }
    const dot = name.indexOf(".");
    const [head, rest] = dot === -1 ? [name, undefined] : [name.slice(0, dot), name.slice(dot + 1)];
    const colon = head.indexOf(":");
    const [base, modifier] = colon === -1 ? [head, undefined] : [head.slice(0, colon), head.slice(colon + 1)];
    if (PASSED_OVER.includes(base) || base.startsWith(PLACE)) {
      throw notSent(`${shownName(base)} is not sent: a server may pass over it and answer every record.`);
    }
    const types = typesOf(at, base);
    if (rest === undefined) return { base, modifier, types };
    refuseNonReference(types, base);
    const to: At = modifier === undefined ? { name: "", kind: "some" } : { name: modifier, kind: kindOf(modifier) };
    return endOf(to, rest, deep + 1);
  }

  function checkModifier({ base, modifier, types }: End, value: string): void {
    if (modifier === undefined || types === undefined) return;
    const shown = shownName(base);
    if (modifier === MISSING) {
      if (value === "true" || value === "false") return;
      throw notSent(`${shown}:missing is true or false.`);
    }
    if (types.includes("reference") && kinds.has(modifier)) {
      throw notSent(`Write the kind in front of the id: ${shown}=${modifier}/123.`);
    }
    if (types.some((type) => MODIFIERS[type]?.includes(modifier) === true)) return;
    const taken = [...new Set(types.flatMap((type) => MODIFIERS[type] ?? [])), MISSING];
    throw notSent(`${shown} is a ${types.join(" or ")} and takes ${list(taken)}, not :${shownName(modifier)}.`);
  }

  function checkValue({ base, types }: End, value: string): void {
    const parts = alternatives(value);
    if (parts.some((part) => part.replaceAll(/[|$]/g, "").trim() === "")) {
      throw notSent(
        `${shownName(base)} has no value, or an empty one between commas. A server may answer every record then.`,
      );
    }
    if (types?.some((type) => type === "date" || type === "composite") !== true) return;
    const comparison = parts.map((part) => PART_OF_A_DATE.exec(part)?.[1]).find((each) => each !== undefined);
    if (comparison === undefined) return;
    const day = comparison === "ge" ? "ge2026-01-01" : "le2026-12-31";
    throw notSent(`Write a whole day behind ${comparison}, such as ${day}.`);
  }

  function checkInclude(name: string, value: string): void {
    const [, from, reference, to] = /^([^:]+):([^:]+)(?::([^:]+))?$/.exec(value) ?? [];
    if (from === undefined || reference === undefined) {
      throw notSent(`Write ${name} as ${name}=Observation:subject, or with a kind behind it.`);
    }
    const kind = kindOf(from);
    if (to !== undefined) kindOf(to);
    if (reference !== "*") refuseNonReference(typesOf({ name: from, kind }, reference), reference);
  }

  function checkOfTheAnswer(name: string, value: string, own: At): void {
    if (INCLUDES.test(name)) return checkInclude(name, value);
    if (value.split(",").some((part) => part.trim() === "")) throw notSent(`${name} has no value.`);
    if (name === "_sort") for (const each of value.split(",")) typesOf(own, each.trim().replace(/^-/, ""));
    const words = WORDS[name];
    if (words !== undefined && !words.includes(value)) throw notSent(`${name} is one of ${words.join(", ")}.`);
    if (name === "_count" && (!/^[1-9]\d{0,6}$/.test(value) || Number(value) > MAX_COUNT)) {
      throw notSent(
        `_count is a whole number from 1 to ${MAX_COUNT.toLocaleString("en-US")}. To count, write _summary=count.`,
      );
    }
  }

  const own = { name: kindName, kind: kindOf(kindName) };
  const seen = new Set<string>();
  for (const [name, value] of pairs) {
    if (isOfTheAnswer(name)) {
      if (ONCE.includes(name) && seen.has(name)) throw notSent(`${name} stands twice.`);
      seen.add(name);
      checkOfTheAnswer(name, value, own);
    } else {
      const end = endOf(own, name);
      checkModifier(end, value);
      checkValue(end, value);
    }
  }
  return { isUnchecked: own.kind.filters.size === 0 && pairs.some(([name]) => !isOfTheAnswer(name)) };
}
