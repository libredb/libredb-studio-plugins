/**
 * What the statement's own list of fields says of the columns: their names where no record came, and the fields of a
 * parent where a record has none, since Salesforce then answers `"Owner": null` and not the fields that were asked for.
 */
import { isInPath, type Token } from "./lex";

export interface SelectList {
  /**
   * The path of each field in the list, a child query by the name of its relationship and a renamed field by its new
   * name, as they are written. What only an answer can name is left out: `FIELDS()`, `TYPEOF` and a call without a
   * name of its own.
   */
  readonly paths: readonly string[];
  /** Whether it is `COUNT()`, which answers a number and no records. */
  readonly isCount: boolean;
}

/** What stands behind the name of an object where it has no other name. */
const CLAUSES = new Set("USING WHERE WITH GROUP HAVING ORDER LIMIT OFFSET FOR UPDATE ALL".split(" "));

const isNamed = (token: Token | undefined, word: string): boolean =>
  token?.kind === "word" && token.text.toUpperCase() === word;

/** The index of the bracket that closes the one at `index`. */
function closing(tokens: readonly Token[], index: number): number {
  let depth = 0;
  for (let at = index; at < tokens.length; at += 1) {
    if (tokens[at]?.text === "(") depth += 1;
    if (tokens[at]?.text === ")" && (depth -= 1) === 0) return at;
  }
  return tokens.length;
}

/** The index of the last token of the bracket or the `TYPEOF` that opens at `at`, whose commas are its own, or `at`. */
function endOfPart(tokens: readonly Token[], at: number): number {
  if (tokens[at]?.text === "(") return closing(tokens, at);
  if (!isNamed(tokens[at], "TYPEOF") || isInPath(tokens, at)) return at;
  const end = tokens.findIndex((token, index) => index > at && isNamed(token, "END") && !isInPath(tokens, index));
  return end === -1 ? tokens.length : end;
}

/** Whether the token at `at` is the word `FROM` and no part of a name. */
const isClauseFrom = (tokens: readonly Token[], at: number): boolean =>
  isNamed(tokens[at], "FROM") && !isInPath(tokens, at) && tokens[at + 1]?.text !== ".";

/** The tokens from `from` up to the `FROM` of the same query, by its commas, and where that `FROM` stands. */
function itemsOf(tokens: readonly Token[], from: number): { items: Token[][]; end: number } {
  const items: Token[][] = [[]];
  let at = from;
  while (at < tokens.length && !isClauseFrom(tokens, at)) {
    const to = endOfPart(tokens, at);
    if (tokens[at]?.text === ",") items.push([]);
    else items.at(-1)?.push(...tokens.slice(at, to + 1));
    at = to + 1;
  }
  return { items, end: at };
}

/** The names of a path that starts at `at`, and the index behind it. */
function pathAt(tokens: readonly Token[], at: number): { names: string[]; end: number } {
  const names: string[] = [];
  let end = at;
  while (tokens[end]?.kind === "word") {
    names.push((tokens[end] as Token).text);
    if (tokens[end + 1]?.text !== ".") return { names, end: end + 1 };
    end += 2;
  }
  return { names, end };
}

/** What the objects behind `FROM` are called, each with the parents that lead to it from the records. */
function objectsAt(tokens: readonly Token[], from: number): Map<string, readonly string[]> {
  const objects = new Map<string, readonly string[]>();
  let at = from;
  do {
    const { names, end } = pathAt(tokens, at + 1);
    const [first = "", ...rest] = names;
    const parents = objects.size === 0 ? [] : [...(objects.get(first.toLowerCase()) ?? [first]), ...rest];
    objects.set(names.join(".").toLowerCase(), parents);
    at = isNamed(tokens[end], "AS") ? end + 1 : end;
    const alias = tokens[at];
    if (alias?.kind === "word" && !CLAUSES.has(alias.text.toUpperCase())) {
      objects.set(alias.text.toLowerCase(), parents);
      at += 1;
    }
  } while (tokens[at]?.text === ",");
  return objects;
}

/** The column of one item of the list, or undefined where only the answer can name it. */
function columnOf(item: readonly Token[], objects: ReadonlyMap<string, readonly string[]>): string | undefined {
  const [first] = item;
  if (first?.text === "(") {
    const { end } = itemsOf(item, 2);
    return pathAt(item, end + 1).names.at(-1);
  }
  if (isNamed(first, "TYPEOF")) return undefined;
  const { names, end } = pathAt(item, 0);
  const isCall = item[end]?.text === "(";
  const alias = item[isCall ? closing(item, end) + 1 : end];
  if (alias?.kind === "word") return alias.text;
  if (isCall || names.length === 0) return undefined;
  const [object = "", ...rest] = names;
  const parents = rest.length === 0 ? undefined : objects.get(object.toLowerCase());
  return [...(parents ?? [object]), ...rest].join(".");
}

/** Reads the list of a statement the gate let pass. */
export function selectListOf(tokens: readonly Token[]): SelectList {
  const { items, end } = itemsOf(tokens, 1);
  const objects = objectsAt(tokens, end);
  const [first = []] = items;
  const isCount = items.length === 1 && first.map(({ text }) => text.toUpperCase()).join("") === "COUNT()";
  const paths = items.map((item) => columnOf(item, objects)).filter((path) => path !== undefined);
  return { paths: isCount ? [] : paths, isCount };
}
