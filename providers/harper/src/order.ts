/** The order, the distinct rows and the total of a SELECT, where a LIMIT makes Harper wrong or it loses the order. */
import { refusedBeforeSend } from "./errors";
import { losesGroupsBy } from "./terms";
import { isName, isSign, STANDS_FOR_VALUE, type Token, wordOf } from "./texts";

export interface Ordering {
  /** For a SELECT that is sent without a LIMIT: its last token in front of its own, and the rows that one asks for. */
  readonly whole?: { readonly last: Token; readonly from: number; readonly to: number } | undefined;
  /** The WHERE of a SELECT that orders its groups by the name or the number of an aggregate. */
  readonly grouped?: readonly Token[] | undefined;
  /** Whether a SELECT orders by an aggregate that is written out. */
  readonly byCall?: boolean;
  /** Whether a SELECT of * orders by a name given with AS, which a column of the table can have too. */
  readonly besideAll?: boolean;
  /** Whether the HAVING of a SELECT compares a MIN or a MAX that can have no value, so that groups can be left out. */
  readonly losesGroups?: boolean;
}

const AGGREGATE = /^(?:array|avg|count|group_concat|mad|max|mean|median|min|mode|prod|sum)$/;
/** The words that stand between the values of an expression. */
const BETWEEN_VALUES = /^(?:and|as|between|case|distinct|else|end|in|is|like|not|or|regexp|then|when)$/;
const NO_TOP = "Harper takes the rows of this TOP before it orders them. Write a LIMIT at the end in its place.";
const LOST =
  "Behind a WHERE, Harper can lose an order by a name given with AS or by the number of a column. Write the column with its table, ORDER BY dog.name, or the expression itself, ORDER BY UPPER(name), and put it in front of the other expressions of the list.";
const NAME_INSIDE =
  "Harper can lose an order by an expression that holds a name given with AS, or one in brackets. Write the column itself in it, as in ORDER BY UPPER(dog.name), without brackets around it.";
const AGGREGATE_ALONE =
  "Harper can order by another expression of the list where ORDER BY names an aggregate that the list does not have in the same words, or an expression that holds one. Put the aggregate into the list and order by it alone, without brackets around it: SELECT breed, MAX(age + 1) AS top, COUNT(*) AS n FROM dog GROUP BY breed ORDER BY COUNT(*).";
const FIRST_ALONE =
  "Harper can order by the first expression of the list where ORDER BY names another one. Write the one to order by in front of the others. Behind each further one write its number too: ORDER BY LENGTH(name), UPPER(name) DESC, 2 DESC.";
const COLUMN_FIRST =
  "Harper can order by another part of the list where it has the column of the ORDER BY more than once, alone or inside an aggregate. Put the column in front of them, and write it in ORDER BY as it stands there, with its table or without it: SELECT breed, COUNT(breed) AS n FROM dog GROUP BY breed ORDER BY breed.";
const NAME_TAKEN =
  "Harper can order by another part of the list where the name given with AS is the name of a column too, and that column stands in front of it. Give it a name that no column has.";
const NUMBER_OF_GROUP =
  "Harper can lose an order by the number of an expression behind a GROUP BY of an expression. Write the expression itself, as in ORDER BY UPPER(name).";
const GROUP_BY_NAME =
  "Harper can make one group of all rows where GROUP BY holds a name given with AS. Write the column or the expression itself, as in GROUP BY UPPER(name).";
const HAVING_NAME =
  "Harper can leave out every row where a HAVING holds a name given with AS. Write the expression itself, as in HAVING COUNT(*) > 1.";
const SAME_GROUP = "Harper answers a GROUP BY that holds the same part twice with an error. Write it once.";
const VALUES_ALONE =
  "Harper answers no row where the list of a SELECT holds values alone. Write a column of the table beside them, and COUNT(*) for COUNT(1).";

const ONE_COLUMN =
  "Harper makes one column of two with the same name, and of two expressions without a name, and here the result cannot tell that one is lost. Give each one a name of its own with AS.";

/** The parts of a list, between its commas. */
export function partsOf(tokens: readonly Token[]): readonly Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    depth += Number(isSign(token, "(")) - Number(isSign(token, ")"));
    if (depth === 0 && isSign(token, ",")) parts.push([]);
    else parts.at(-1)?.push(token);
  }
  return parts;
}

/** What a part reads. Harper takes the name of a function in any case, and every other one as it is written. */
const readIn = (part: readonly Pick<Token, "kind" | "value">[]): string =>
  JSON.stringify(
    part.map(({ kind, value }, at) => {
      const word = value.toLowerCase();
      if (kind === "word" && STANDS_FOR_VALUE.test(word)) return [kind, word];
      const behind = part[at + 1];
      return [kind === "word" ? "name" : kind, behind?.kind === "sign" && behind.value === "(" ? word : value];
    }),
  );

/** `part` without the table of each of its columns. */
const withoutTables = (part: readonly Token[]): readonly Token[] =>
  part.filter((token, at) => !isSign(token, ".") && !isSign(part[at + 1], "."));

/** `part` without the brackets around all of it, however many. */
function withoutBrackets(part: readonly Token[]): readonly Token[] {
  const opened: number[] = [];
  /** Where each bracket closes, by the place it opens at. */
  const closes = new Map<number, number>();
  for (const [at, token] of part.entries()) {
    if (isSign(token, "(")) opened.push(at);
    else if (isSign(token, ")")) closes.set(opened.pop() ?? -1, at);
  }
  let around = 0;
  while (closes.get(around) === part.length - 1 - around) around += 1;
  return part.slice(around, part.length - around);
}

/** Whether a part of a SELECT is a column by its name alone, with or without its table. */
const isColumn = (part: readonly Token[]): boolean =>
  part.length % 2 === 1 &&
  !(part.length === 1 && STANDS_FOR_VALUE.test(wordOf(part[0]))) &&
  part.every((token, at) => (at % 2 ? isSign(token, ".") : isName(token) || isSign(token, "*")));

/** Whether an aggregate is worked out in a part of a SELECT. */
const aggregates = (part: readonly Token[]): boolean =>
  part.some((token, at) => AGGREGATE.test(wordOf(token)) && isSign(part[at + 1], "("));

/** Whether a part of a SELECT is one call of an aggregate and nothing beside it. */
const isCall = (part: readonly Token[]): boolean =>
  AGGREGATE.test(wordOf(part[0])) && withoutBrackets(part.slice(1)).length < part.length - 1;

/** `part` without what stands in the brackets of its aggregates, where a name is always a column of the table. */
function withoutCalls(part: readonly Token[]): readonly Token[] {
  const kept: Token[] = [];
  let [depth, inside] = [0, 0];
  for (const [at, token] of part.entries()) {
    if (isSign(token, "(")) depth += 1;
    if (inside === 0 && isSign(token, "(") && AGGREGATE.test(wordOf(part[at - 1]))) inside = depth;
    if (inside === 0 && !(AGGREGATE.test(wordOf(token)) && isSign(part[at + 1], "("))) kept.push(token);
    if (isSign(token, ")")) {
      if (depth === inside) inside = 0;
      depth -= 1;
    }
  }
  return kept;
}

const isNumber = (item: readonly Token[]): boolean => item.length === 1 && item[0]?.kind === "number";

/** Whether an expression holds a name of `names`, which are in lower case, where a column without its table stands. */
const holdsOneOf = (names: ReadonlyMap<string, unknown>, item: readonly Token[]): boolean =>
  item.some((token, at) => {
    const [before, behind] = [item[at - 1], item[at + 1]];
    if (!isName(token) || isSign(before, ".") || isSign(behind, ".") || isSign(behind, "(")) return false;
    return names.has(token.value.toLowerCase());
  });

interface Listed {
  /** Its tokens without its name. */
  readonly part: readonly Token[];
  /** What it reads without its name. */
  readonly own: string;
  /** The same with the table of each column. */
  readonly exact: string;
  /** The name given to it, with AS or without. */
  readonly name: string | undefined;
  readonly kind: "column" | "aggregate" | "expression";
  /** Whether Harper can order by it for any expression of the ORDER BY. An aggregate of an expression is taken so too. */
  readonly isTaken: boolean;
  /** Whether it is COUNT(*) without a name, which Harper can order by for any other call or expression of the ORDER BY. */
  readonly isBareCount: boolean;
  /** The column that it is, or that it is the aggregate of. */
  readonly column: readonly Token[] | undefined;
  /** Whether it is worked out from no column. */
  readonly isValue: boolean;
}

/** Whether `token`, the one at `at` of a part without its name, is a column or the * of all of them. */
function readsColumn(own: readonly Token[], token: Token, at: number): boolean {
  const [before, word] = [own[at - 1], wordOf(token)];
  if (isSign(token, "*")) return before === undefined || isSign(before, "(");
  const isType = wordOf(before) === "as" || (isSign(before, "(") && wordOf(own[at - 2]) === "convert");
  return (
    isName(token) && !isType && !isSign(own[at + 1], "(") && !BETWEEN_VALUES.test(word) && !STANDS_FOR_VALUE.test(word)
  );
}

/** A part of the list of a SELECT, whose columns `read` hands on with their tables or without them. */
function listed(part: readonly Token[], read: (part: readonly Token[]) => readonly Token[]): Listed {
  const [before, last] = part.slice(-2);
  const isBehindAs = wordOf(before) === "as";
  const isNamed =
    isName(last) &&
    (isBehindAs || before?.kind !== "sign" || before.value === ")") &&
    !/^(?:end|null|true|false)$/.test(wordOf(last));
  const own = isNamed ? part.slice(0, isBehindAs ? -2 : -1) : part;
  const kind = isColumn(own) ? "column" : aggregates(own) ? "aggregate" : "expression";
  const argument = own.slice(wordOf(own[2]) === "distinct" ? 3 : 2, -1);
  return {
    part: own,
    own: readIn(read(withoutBrackets(own))),
    exact: readIn(own),
    name: isNamed ? last?.value : undefined,
    kind,
    isTaken: kind === "expression" || (kind === "aggregate" && !isColumn(argument)),
    column: kind === "column" ? own : isCall(own) ? argument : undefined,
    isBareCount: !isNamed && isCall(own) && argument.length === 1 && isSign(argument[0], "*"),
    isValue: !own.some((token, at) => readsColumn(own, token, at)),
  };
}

/** The name of a part of a list in the answer, or undefined for an expression that is given none. */
const nameOf = ({ name, kind, part }: Pick<Listed, "name" | "kind" | "part">): string | undefined =>
  name ?? (kind === "column" ? part.at(-1)?.value : undefined);

/** The names of the columns in the answer of a SELECT, as far as it says them. */
export const namesInAnswer = (list: readonly (readonly Token[])[]): ReadonlySet<string> =>
  new Set(list.flatMap((part) => nameOf(listed(part, (each) => each)) ?? []));

/** @throws The refusal of two columns of one table with one name, beside a * or in a DISTINCT. An expression has none. */
function refuseSameNames(columns: readonly Listed[]): void {
  const names = columns
    .filter(({ part }) => !isSign(part.at(-1), "*"))
    .flatMap(({ name, kind, part }) =>
      kind === "aggregate" && name === undefined ? [] : [nameOf({ name, kind, part })],
    );
  if (new Set(names).size < names.length) throw refusedBeforeSend(ONE_COLUMN);
}

/** The name of the column that a part of a list is, or that it is the aggregate of. */
const columnNameOf = ({ column }: Listed): string | undefined =>
  column !== undefined && isColumn(column) ? column.at(-1)?.value : undefined;

/** @throws The refusal of a GROUP BY or a HAVING by a name given with AS, which Harper takes for a column without a value. */
function refuseNamesOfGroups(
  groups: readonly (readonly Token[])[],
  having: readonly Token[],
  columns: readonly Listed[],
  byName: ReadonlyMap<string, Listed>,
): void {
  for (const [token, ...more] of groups) {
    if (token === undefined || more.length > 0) continue;
    // A name that the list writes in an expression too is a column of the table.
    const isOfTable = columns.some(({ part }) => part.some((each) => isName(each) && each.value === token.value));
    if (!isOfTable && columns.some(({ name }) => name === token.value)) throw refusedBeforeSend(GROUP_BY_NAME);
  }
  if (holdsOneOf(byName, withoutCalls(having))) throw refusedBeforeSend(HAVING_NAME);
}

/** @throws The refusal of a SELECT that Harper would answer in another order. The parts of its list are `list`. */
export function orderingOf(tokens: readonly Token[], list: readonly Token[][], isJoin: boolean): Ordering {
  const place = (words: RegExp, from = 0) => tokens.findIndex((token, at) => at >= from && words.test(wordOf(token)));
  const [where, group, order] = [place(/^where$/), place(/^group$/), place(/^order$/)];
  const bound = place(/^(?:limit|offset|fetch)$/, place(/^from$/) + 1);
  const end = bound === -1 ? tokens.length : bound;
  // Of two tables, both may have a column of that name.
  const read = isJoin ? (part: readonly Token[]) => part : withoutTables;
  const columns = list.map((part) => listed(part, read));
  if (where === -1 && !isJoin && place(/^from$/) !== -1 && columns.every(({ isValue }) => isValue)) {
    throw refusedBeforeSend(VALUES_ALONE);
  }
  const isDistinct = /^(?:distinct|unique)$/.test(wordOf(tokens[1]));
  const hasAll = columns.some(({ part }) => isSign(part.at(-1), "*"));
  if (!isJoin && (isDistinct || hasAll)) refuseSameNames(columns);
  /** What has another name than its own, by that name in lower case. */
  const byName = new Map<string, Listed>();
  for (const column of columns) {
    const { own, name } = column;
    if (name === undefined || own === readIn([{ kind: "name", value: name }])) continue;
    if (!byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), column);
  }
  const givenNames = new Set(columns.map(({ name }) => name));
  const owns = new Set(columns.map(({ own }) => own));
  /** The first part of the list that has a name, or is or aggregates the column of that name. */
  const firstOf = new Map<string, Listed>();
  for (const column of columns) {
    for (const by of [column.name, columnNameOf(column)]) {
      if (by !== undefined && !firstOf.has(by)) firstOf.set(by, column);
    }
  }
  const having = place(/^having$/);
  const groups =
    group === -1 ? [] : partsOf(tokens.slice(group + 2, having !== -1 ? having : order !== -1 ? order : end));
  const kept = having === -1 ? [] : tokens.slice(having + 1, order !== -1 ? order : end);
  refuseNamesOfGroups(groups, kept, columns, byName);
  if (new Set(groups.map((part) => readIn(read(withoutBrackets(part))))).size < groups.length) {
    throw refusedBeforeSend(SAME_GROUP);
  }
  const losesGroups = having !== -1 && losesGroupsBy(kept, groups, { isJoin, hasWhere: where !== -1 });
  const isByExpression = groups.some((part) => !isColumn(part));
  const renamed = new Set([...byName.values()].map(({ own }) => own));
  const first = columns.find(({ isTaken }) => isTaken)?.own;
  /** What Harper can order by for an expression of the list: the first one, or a COUNT(*) without a name before it. */
  const front = columns.find(({ isTaken, isBareCount }) => isTaken || isBareCount)?.own;
  const exacts = new Set(columns.map(({ exact }) => exact));
  const hasBareCount = columns.some(({ isBareCount }) => isBareCount);
  /** By a column: the first part that is it or an aggregate of it, whether one is the column, and whether more are. */
  const holding = new Map<string, { exact: string; isListed: boolean; isDoubled: boolean }>();
  for (const { column = [], exact, kind } of columns) {
    // A column with its table is met by its name alone too.
    for (const by of new Set([readIn(column), readIn(withoutTables(column))])) {
      const held = holding.get(by);
      const isListed = kind === "column" || held?.isListed === true;
      holding.set(by, { exact: held?.exact ?? exact, isListed, isDoubled: held !== undefined });
    }
  }
  /** The names of the columns that the list has without their table. */
  const bare = new Set(columns.flatMap(({ column }) => (column?.length === 1 ? [readIn(column)] : [])));
  const items = (order === -1 ? [] : partsOf(tokens.slice(order + 2, end))).map((part) => {
    const ends = part.findIndex((token) => /^(?:asc|desc)$/.test(wordOf(token)));
    const item = ends === -1 ? part : part.slice(0, ends);
    return { item, own: readIn(read(withoutBrackets(item))), isDown: wordOf(part[ends]) === "desc" };
  });
  const numbered = (item: readonly Token[] = []) => (isNumber(item) ? columns[Number(item[0]?.value) - 1] : undefined);
  /** What the rows are ordered by in front of the item at hand. */
  const before = new Set<string>();
  let grouped: Ordering["grouped"];
  let isCut = false;
  for (const [at, { item, own, isDown }] of items.entries()) {
    const isAlone = item.length === 1 && isName(item[0]);
    const column = isAlone ? byName.get((item[0] as Token).value.toLowerCase()) : numbered(item);
    const alone = readIn(withoutTables(item));
    const held = holding.get(item.length > 1 && !bare.has(alone) ? own : alone);
    if (group !== -1 && isColumn(item) && held?.isDoubled === true && held.isListed && held.exact !== readIn(item)) {
      throw refusedBeforeSend(COLUMN_FIRST);
    }
    if (isAlone) {
      const { value } = item[0] as Token;
      const taken = firstOf.get(value);
      if (taken !== undefined && taken.name !== value && givenNames.has(value)) {
        throw refusedBeforeSend(NAME_TAKEN);
      }
    }
    if (isNumber(item) || column !== undefined) {
      isCut = true;
      // A number behind what it stands for is passed over.
      const isKnown = isNumber(item) && column !== undefined && before.has(column.own);
      if (isByExpression && isNumber(item) && column?.kind === "expression" && !isKnown) {
        throw refusedBeforeSend(NUMBER_OF_GROUP);
      }
      if (where !== -1 && !isKnown) {
        if (column?.kind !== "aggregate") throw refusedBeforeSend(LOST);
        if (group !== -1) grouped = tokens.slice(where, group);
      }
    } else if (isColumn(item)) {
      isCut ||= renamed.has(own) || item.at(-1)?.value.includes(",") === true;
    } else if (!aggregates(item)) {
      isCut = true;
      const next = items[at + 1];
      const isNumbered = numbered(next?.item)?.own === own && next?.isDown === isDown;
      const ahead = owns.has(own) ? front : first;
      if (ahead !== undefined && own !== ahead && !(before.has(ahead) && isNumbered && !isByExpression)) {
        throw refusedBeforeSend(FIRST_ALONE);
      }
      if (own !== first && holdsOneOf(byName, item)) throw refusedBeforeSend(NAME_INSIDE);
    } else if (first !== undefined || hasBareCount) {
      // Harper knows a call again that the list has in the same words. Any other item is an expression for it.
      const isRight = isCall(item) ? exacts.has(readIn(item)) : own === first;
      if (!isRight) throw refusedBeforeSend(AGGREGATE_ALONE);
    }
    before.add(own);
  }
  const byCall = items.some(({ item }) => aggregates(item));
  const besideAll = hasAll && items.some(({ item }) => item.length === 1 && holdsOneOf(byName, item));
  const isRight = !isCut || isJoin || group !== -1 || items.some(({ item }) => isNumber(item));
  const hasTop = tokens.slice(1, 3).some((token) => wordOf(token) === "top");
  // Harper works out ROUND(AVG(age), 1) from as many rows as the LIMIT says, and AVG(age) from all of them.
  const isOfLimit =
    group === -1 && !isJoin && !hasTop && columns.some(({ kind, part }) => kind === "aggregate" && !isCall(part));
  if (isRight && !isOfLimit && !isDistinct) {
    return { grouped, byCall, besideAll, losesGroups, whole: undefined };
  }
  if (hasTop) throw refusedBeforeSend(NO_TOP);
  const [from = 0, rows = Number.POSITIVE_INFINITY] = [/^offset$/, /^(?:limit|next)$/].map((words) => {
    const at = place(words, end);
    return at === -1 ? undefined : Math.floor(Number(tokens[at + 1]?.value));
  });
  return { grouped, byCall, besideAll, losesGroups, whole: { last: tokens[end - 1] as Token, from, to: from + rows } };
}
