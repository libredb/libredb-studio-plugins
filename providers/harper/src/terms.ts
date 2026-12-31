/**
 * What a HAVING and an ON of a SELECT may hold. Harper loses groups and rows by many a condition there and says nothing
 * of it, so a form is sent because its answers were compared with another database, and refused because they were not.
 */
import { BY_AN_INDEX, refusedBeforeSend } from "./errors";
import type { Side } from "./self-join";
import { isName, isSign, STANDS_FOR_VALUE, type Token, wordOf } from "./texts";

const HAVING_TERMS =
  "A HAVING takes COUNT(*), COUNT(DISTINCT column), the COUNT, SUM, AVG, MIN or MAX of a column, and a column that the GROUP BY holds alone, in a join its only one. Each is compared with a value, by =, <>, <, <=, >, >=, BETWEEN or IN, and joined with AND and OR. Harper can lose groups by anything else. Write a condition on the rows into the WHERE, as in WHERE YEAR(born) > 2015.";
const EXTREME_HAVING = `Harper leaves out every group where a HAVING compares a MIN or a MAX with a text, or with true and false, and no WHERE goes by an index. ${BY_AN_INDEX}`;
const ON_TERMS =
  "An ON takes table.column = joined_table.column, and joined with AND a column beside a value, by =, <>, <, <=, >, >=, BETWEEN or IN, and NOT table.column IS NULL. Harper can lose rows by anything else. Beside a JOIN write it into the WHERE. Beside a LEFT JOIN or a RIGHT JOIN write IS NOT NULL as NOT owner.city IS NULL, and an OR of one column as an IN.";
const NOT_FIRST =
  "Harper can put values of another row into the rows that a RIGHT JOIN or a FULL JOIN adds behind another join. Write it as the first join, or begin with its table and write each join as a LEFT JOIN.";
const CROSSED =
  "Harper can leave out every row of a CROSS JOIN. Write a comma for the CROSS JOIN, and a condition on the key of each table into the WHERE, as in FROM shop.dog AS a, shop.owner AS b WHERE a.id > 0 AND b.id > 0.";
const WITHOUT_ON =
  "Harper can leave out every row of a JOIN without an ON. Write one, as in ON dog.owner = owner.id, or a comma for the JOIN and a condition on the key of each table in the WHERE, as in FROM shop.dog AS a, shop.owner AS b WHERE a.id > 0 AND b.id > 0.";

/** What is read at a place, and where the token behind it stands. */
interface Column {
  /** The table in front of it. */
  readonly side: string | undefined;
  readonly name: string;
  readonly next: number;
}
interface Value {
  readonly kind: "number" | "text" | "truth";
  readonly next: number;
}

/** The column at `at`, with its table or without one. */
function columnAt(tokens: readonly Token[], at: number): Column | undefined {
  const [first, point, second] = tokens.slice(at, at + 3) as [Token, Token, Token];
  if (!isName(first)) return undefined;
  if (isSign(point, ".")) return isName(second) ? { side: first.value, name: second.value, next: at + 3 } : undefined;
  return STANDS_FOR_VALUE.test(wordOf(first)) ? undefined : { side: undefined, name: first.value, next: at + 1 };
}

function valueAt(tokens: readonly Token[], at: number): Value | undefined {
  const token = tokens[at];
  if (isSign(token, "-") && tokens[at + 1]?.kind === "number") return { kind: "number", next: at + 2 };
  if (token?.kind === "number" || token?.kind === "text") return { kind: token.kind, next: at + 1 };
  return /^(?:true|false)$/.test(wordOf(token)) ? { kind: "truth", next: at + 1 } : undefined;
}

/** What stands behind a comparison at `at` with a value, or with several of one kind. */
function comparedAt(tokens: readonly Token[], at: number): Value | undefined {
  const [sign, word] = [tokens[at], wordOf(tokens[at])];
  if (sign?.kind === "sign" && /^(?:[<>]=?|<>|!?=)$/.test(sign.value)) return valueAt(tokens, at + 1);
  if (word === "between") {
    const low = valueAt(tokens, at + 1);
    const high = low !== undefined && wordOf(tokens[low.next]) === "and" ? valueAt(tokens, low.next + 1) : undefined;
    return high?.kind === low?.kind ? high : undefined;
  }
  if (word !== "in" || !isSign(tokens[at + 1], "(")) return undefined;
  const first = valueAt(tokens, at + 2);
  let last = first;
  while (last !== undefined && isSign(tokens[last.next], ",")) last = valueAt(tokens, last.next + 1);
  return last !== undefined && last.kind === first?.kind && isSign(tokens[last.next], ")")
    ? { kind: last.kind, next: last.next + 1 }
    : undefined;
}

/**
 * Whether `tokens` are terms with one of the words `links` between two of them, and brackets around them or none.
 * `termAt` answers where the token behind the term at a place stands.
 */
function areTerms(tokens: readonly Token[], links: RegExp, termAt: (at: number) => number | undefined): boolean {
  let [at, depth] = [0, 0];
  for (;;) {
    for (; isSign(tokens[at], "("); at += 1) depth += 1;
    const next = termAt(at);
    if (next === undefined) return false;
    for (at = next; isSign(tokens[at], ")"); at += 1) depth -= 1;
    if (at === tokens.length) return depth === 0;
    if (!links.test(wordOf(tokens[at]))) return false;
    at += 1;
  }
}

/** The aggregate of a column at `at`, and COUNT(*). */
function aggregateAt(
  tokens: readonly Token[],
  at: number,
): { readonly name: string; readonly next: number } | undefined {
  const name = wordOf(tokens[at]);
  if (!/^(?:avg|count|max|min|sum)$/.test(name) || !isSign(tokens[at + 1], "(")) return undefined;
  const isCount = name === "count";
  if (isCount && isSign(tokens[at + 2], "*")) return { name, next: at + 4 };
  const column = columnAt(tokens, isCount && wordOf(tokens[at + 2]) === "distinct" ? at + 3 : at + 2);
  return column !== undefined && isSign(tokens[column.next], ")") ? { name, next: column.next + 1 } : undefined;
}

/**
 * Whether the HAVING of a SELECT compares a MIN or a MAX that can have no value, so that groups can be left out.
 *
 * @throws The refusal of a HAVING with a term that was not compared, or that Harper answers without a row.
 */
export function losesGroupsBy(
  having: readonly Token[],
  groups: readonly (readonly Token[])[],
  { isJoin, hasWhere }: { readonly isJoin: boolean; readonly hasWhere: boolean },
): boolean {
  if (having.length === 0) return false;
  const nameOf = ({ side, name }: Column): string => JSON.stringify(isJoin ? [side, name] : [name]);
  const alone = new Set<string>();
  for (const part of isJoin && groups.length > 1 ? [] : groups) {
    const column = columnAt(part, 0);
    if (column?.next === part.length) alone.add(nameOf(column));
  }
  let losesGroups = false;
  const areAllowed = areTerms(having, /^(?:and|or)$/, (at) => {
    const aggregate = aggregateAt(having, at);
    const column = aggregate === undefined ? columnAt(having, at) : undefined;
    if (aggregate === undefined && (column === undefined || !alone.has(nameOf(column)))) return undefined;
    const value = comparedAt(having, (aggregate ?? column)?.next ?? at);
    if (aggregate === undefined || value === undefined || value.kind === "number") return value?.next;
    if (!/^m/.test(aggregate.name)) return undefined;
    if (!hasWhere) throw refusedBeforeSend(EXTREME_HAVING);
    losesGroups = true;
    return value.next;
  });
  if (!areAllowed) throw refusedBeforeSend(HAVING_TERMS);
  return losesGroups;
}

/** The words that end an ON beside a comma. */
const ENDS_ON = /^(?:cross|fetch|full|group|having|inner|join|left|limit|natural|offset|on|order|outer|right|where)$/;

/** Where the ON whose terms begin at `from` ends. */
function endOfOn(tokens: readonly Token[], from: number): number {
  let depth = 0;
  for (let at = from; at < tokens.length; at += 1) {
    const token = tokens[at];
    depth += Number(isSign(token, "(")) - Number(isSign(token, ")"));
    if (depth > 0 || isSign(tokens[at - 1], ".")) continue;
    if (isSign(token, ",") || ENDS_ON.test(wordOf(token))) return at;
  }
  return tokens.length;
}

/** Whether the join that begins at `at` adds rows of the table it joins: a RIGHT, a FULL and a bare OUTER JOIN. */
function addsRows(tokens: readonly Token[], at: number): boolean {
  const [before, word, behind] = [wordOf(tokens[at - 1]), wordOf(tokens[at]), wordOf(tokens[at + 1])];
  if (word === "outer") return behind === "join" && before !== "left";
  return /^(?:right|full)$/.test(word) && /^(?:outer|join)$/.test(behind);
}

/** Whether the JOIN at `at` is a NATURAL one, which has no ON. */
function isNatural(tokens: readonly Token[], at: number): boolean {
  let first = at - 1;
  while (/^(?:full|inner|left|outer|right)$/.test(wordOf(tokens[first]))) first -= 1;
  return wordOf(tokens[first]) === "natural";
}

/**
 * @throws The refusal of an ON with a term that was not compared, or that names no column of the table it joins, and of
 * a RIGHT JOIN and a FULL JOIN behind another join, of a CROSS JOIN and of a JOIN without an ON.
 */
export function refuseOn(tokens: readonly Token[], sides: readonly Side[]): void {
  /** The names of the tables in front of a place, the last one last. */
  const names = new Set<string>();
  let known = 0;
  /** Whether the ON or the USING of a JOIN is still to come. */
  let isOpen = false;
  for (const [at, token] of tokens.entries()) {
    const word = isSign(tokens[at - 1], ".") ? "" : wordOf(token);
    if (isOpen && !/^(?:on|using)$/.test(word) && (isSign(token, ",") || ENDS_ON.test(word))) {
      throw refusedBeforeSend(WITHOUT_ON);
    }
    if (word === "join") isOpen = !isNatural(tokens, at);
    else if (/^(?:on|using)$/.test(word)) isOpen = false;
    for (; known < sides.length && (sides[known] as Side).at < at; known += 1) names.add((sides[known] as Side).name);
    if (wordOf(token) === "cross" && wordOf(tokens[at + 1]) === "join") throw refusedBeforeSend(CROSSED);
    if (known > 1 && addsRows(tokens, at)) throw refusedBeforeSend(NOT_FIRST);
    if (wordOf(token) !== "on" || isSign(tokens[at - 1], ".")) continue;
    // Without two tables in front of it, it is a word where a name stands, which Harper answers with an error.
    if (known < 2) continue;
    const terms = tokens.slice(at + 1, endOfOn(tokens, at + 1));
    const joined = sides[known - 1]?.name;
    let isJoined = false;
    const columnOf = (place: number): Column | undefined => {
      const column = columnAt(terms, place);
      return column?.side !== undefined && names.has(column.side) ? column : undefined;
    };
    const areAllowed = areTerms(terms, /^and$/, (place) => {
      if (wordOf(terms[place]) === "not") {
        const { next } = columnOf(place + 1) ?? {};
        const isNull = next !== undefined && wordOf(terms[next]) === "is" && wordOf(terms[next + 1]) === "null";
        return isNull ? next + 2 : undefined;
      }
      const column = columnOf(place);
      if (column === undefined) return undefined;
      const other = isSign(terms[column.next], "=") ? columnOf(column.next + 1) : undefined;
      if (other === undefined) return comparedAt(terms, column.next)?.next;
      isJoined ||= column.side !== other.side && [column.side, other.side].includes(joined);
      return column.side === other.side ? undefined : other.next;
    });
    if (!areAllowed || !isJoined) throw refusedBeforeSend(ON_TERMS);
  }
  if (isOpen) throw refusedBeforeSend(WITHOUT_ON);
}
