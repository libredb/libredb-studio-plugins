/** A table joined with itself, whose two sides a server older than 5.4 does not keep apart in every condition. */
import { refusedBeforeSend } from "./errors";
import { isName, isSign, type Token, wordOf } from "./texts";

/** A table of a SELECT under the name its columns stand behind. */
export interface Side {
  readonly name: string;
  /** Where the last word of its table stands in the statement. */
  readonly at: number;
  /** What tells the table from another one. */
  readonly table: string;
}

const MIXED =
  "Harper before 5.4 can lose rows where a table is joined with itself and the WHERE compares a column that the ON names of the other side. Write WHERE a.id + 0 > 9 for a number and CONCAT(a.name, '') = 'x' for a text.";
const MIXED_ORDER =
  "Harper before 5.4 can lose a value and the order where a table is joined with itself, the WHERE compares a column of one side and the ORDER BY names that column. Write WHERE b.age + 0 > 9 for a number and CONCAT(b.name, '') = 'x' for a text.";
/** The words behind the tables of a SELECT, one of which ends an ON. */
const ENDS_ON = /^(?:join|where|group|having|order|limit|offset)$/;
/** The comparisons for which Harper goes by an index. */
const COMPARES = /^(?:[<>]=?|=)$/;

type Sides = Map<string, Set<string>>;

const columnOf = (table: string | undefined, column: string): string => JSON.stringify([table, column]);
/** What stands for every column of a table, which no column has for its name. */
const everyOf = (table: string | undefined): string => JSON.stringify([table]);

const compares = (token: Token | undefined): boolean => token?.kind === "sign" && COMPARES.test(token.value);

/** Whether an expression goes on with `token`. */
const goesOn = (token: Token | undefined): boolean => token?.kind === "sign" && /^[+\-*/%]$/.test(token.value);

/**
 * @throws The refusal of a WHERE that compares a column which an ON names of the other side of a table, or by which the
 * SELECT orders where it names it of both sides.
 */
export function refuseMixedSides(tokens: readonly Token[], sides: readonly Side[]): void {
  const tableOf = new Map(sides.map(({ name, table }) => [name, table]));
  /** The sides of each table whose column an ON names, by that column. */
  const joined = new Map<string, Set<string>>();
  /** The sides of each table whose column is named outside of an ON, compared in the WHERE and ordered by. */
  const [named, compared, ordered] = [new Map(), new Map(), new Map()] as [Sides, Sides, Sides];
  const keep = (to: Sides, column: string, side: string) => to.set(column, (to.get(column) ?? new Set()).add(side));
  let part = "";
  for (const [at, token] of tokens.entries()) {
    const word = isSign(tokens[at - 1], ".") ? "" : wordOf(token);
    if (word === "on" || ENDS_ON.test(word)) part = word;
    // A * alone in the list names every column of both sides.
    const isStar = isSign(token, "*") && (isSign(tokens[at + 1], ",") || wordOf(tokens[at + 1]) === "from");
    if (isStar && !isSign(tokens[at - 1], ".")) for (const { name, table } of sides) keep(named, everyOf(table), name);
    const [point, column, behind] = tokens.slice(at + 1, at + 4);
    if (!isName(token) || !isSign(point, ".") || column === undefined || isSign(behind, ".")) continue;
    const { value: side } = token;
    const table = tableOf.get(side);
    const own = isSign(column, "*") ? everyOf(table) : columnOf(table, column.value);
    const sidesOf = joined.get(own) ?? new Set();
    if (part === "on") joined.set(own, sidesOf.add(side));
    else keep(named, own, side);
    if (part === "order") keep(ordered, own, side);
    const isCompared = compares(behind) || wordOf(behind) === "in" || (compares(tokens[at - 1]) && !goesOn(behind));
    if (part !== "where" || !isCompared) continue;
    if (sidesOf.size > Number(sidesOf.has(side))) throw refusedBeforeSend(MIXED);
    keep(compared, own, side);
  }
  const first = sides[0]?.name;
  for (const [column, by] of ordered) {
    const bounds = compared.get(column);
    const [table] = JSON.parse(column) as [string | undefined];
    const sidesOf = new Set([...(named.get(column) ?? []), ...(named.get(everyOf(table)) ?? [])]);
    if (bounds === undefined || sidesOf.size < 2) continue;
    // The first table is read by its own condition, and is right.
    if ([...bounds, ...by].some((side) => side !== first)) throw refusedBeforeSend(MIXED_ORDER);
  }
}
