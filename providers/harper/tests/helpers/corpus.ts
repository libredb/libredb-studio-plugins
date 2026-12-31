/**
 * Texts put together at random from a seed, and what Harper's own parser is to read in each that the gate lets pass.
 * `harper-live.ts` asks the parser of a server, and keeps what it said of some for the unit test.
 */
import { FUNCTIONS } from "../../src/functions";
import { verdictOf } from "../../src/gate";
import { readText, wordOf } from "../../src/texts";
import { HarperError } from "../../src/errors";

const WHOLE = [
  "SELECT * FROM shop.dog",
  "SELECT id, 'a' FROM shop.dog WHERE s = 'b'",
  "SELECT `id` FROM `shop`.`dog` -- c",
  "SELECT /* c */ UPPER('x') AS q, a FROM shop.dog",
  "SELECT * FROM shop.dog AS d JOIN shop.item AS i ON d.id = i.id ORDER BY d.id LIMIT 5",
  "SELECT dog.a, COUNT(*) FROM shop.dog, shop.item GROUP BY dog.a HAVING COUNT(*) > 1 ORDER BY dog.a, item.b",
  "SELECT TOP 5 d.a FROM shop.dog d LEFT JOIN shop.item USING (id) WHERE d.a IN (1, 2) AND NOT (d.b = 1)",
  "INSERT INTO shop.dog (id, a) VALUES (1, 'x'), (2, UPPER('y'))",
  "UPDATE shop.dog SET a = 'x', b = d WHERE id = 1 AND s = 'y'",
  "DELETE FROM shop.dog WHERE id = 1 AND a IN ('x', 'y')",
];
const PIECES =
  "' \" ` `` [ ] -- /* */ \\ ; ( ) , . _ ! @ $ ? : -> = * 1 a id 'x' \"y\" `z` '' \\' \\\\ FROM shop.dog WHERE AND INTO NEW SELECT UNION DELETE UPPER nosuch 1+1 # { } N X VALUE AS :: || LIMIT 9 GO SEARCH INSERT UPDATE INTERVAL ON USING JOIN IN VALUES TOP LEFT KEY OPEN key close LAST ORDER BY OFFSET SCHEMA x.y INFORMATION_SCHEMA inserted 1e3 BETWEEN CASE WHEN THEN END MAX OVER ANY".split(
    " ",
  );
const CLAUSES = [
  " ``a`` ",
  "; DELETE FROM shop.dog ",
  " GO DELETE FROM shop.dog ",
  " INTO shop.copy ",
  " nosuch(1) ",
  " NEW a ",
  " (SELECT 1) ",
  " (INSERT shop.dog VALUES (1)) ",
  " (SEARCH a FROM shop.dog) ",
  " INTERVAL 1 day ",
  " @x ",
  " FROM 'x' ",
  ", 'x' ",
  " JOIN 'x' ",
  " UNION SELECT 1 ",
  ", shop.item ",
  " LIMIT 0 ",
  " upper('x') ",
];
/** The names of the texts above that are no words of SQL. */
const OWN_NAMES: ReadonlySet<string> = new Set(["a", "b", "d", "i", "id", "q", "s", "dog", "item", "shop"]);
const BETWEEN = ["", "", " ", " ", "\n", "\t", "\r", "\u00a0", "/**/"];

/** `count` texts, the same ones for the same seed. */
export function* corpus(seed: number, count: number): Generator<string> {
  let state = seed;
  const below = (most: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % most;
  };
  const one = (of: readonly string[]): string => of[below(of.length)] as string;
  for (let made = 0; made < count; made += 1) {
    let text = one(WHOLE);
    for (let changes = below(5) + 1; changes > 0; changes -= 1) {
      const at = 6 + below(text.length - 5);
      const piece = below(4) === 0 ? one(CLAUSES) : one(PIECES);
      text = `${text.slice(0, at)}${one(BETWEEN)}${piece}${one(BETWEEN)}${text.slice(at)}`;
    }
    yield text;
  }
}

/** What the parser of a server reads in one statement, or null for one it does not read. */
export interface Parsed {
  /** How many statements the text holds, and how many SELECTs. */
  readonly statements: number;
  readonly selects: number;
  readonly kind: string;
  /** The tables it reads, and what stands in the place of one. */
  readonly tables: readonly string[];
  readonly others: readonly string[];
  /** The functions it calls that are no aggregates of the parser. */
  readonly functions: readonly string[];
  /** The parts of a kind that no text of the package holds, by the name the parser gives it. */
  readonly forms: readonly string[];
  /** Whether it has a condition. */
  readonly where: boolean;
  /** Every name, text and number of it. */
  readonly values: readonly string[];
}

/** The statement sent for `text`, or undefined where the gate refuses it. */
export function passed(text: string): string | undefined {
  try {
    const reading = readText(text);
    verdictOf(reading);
    return reading.statement;
  } catch (error) {
    if (error instanceof HarperError) return undefined;
    throw error;
  }
}

/** Names are compared with their case: the parser lowers some words of SQL that stand as one. */
const sorted = (names: readonly string[]): string => names.toSorted().join();

/** The names, texts and numbers of `statement` that the parser passed over. */
function lost(statement: string, { values }: Parsed): readonly string[] {
  const kept = new Set(values);
  return readText(statement).tokens.flatMap(({ kind, value }) => {
    const held = kind === "number" ? String(Number(value)) : kind === "text" ? value.replaceAll("''", "'") : value;
    const isNamed = kind === "word" ? OWN_NAMES.has(value) : kind !== "sign";
    return isNamed && !kept.has(held) ? [value] : [];
  });
}

/** What the gate says of `statement` otherwise than the parser. */
export function differences(statement: string, parsed: Parsed): readonly string[] {
  const { tokens, ...reading } = readText(statement);
  const { kind, tables } = verdictOf({ tokens, ...reading });
  const said = tables.map(({ database, table }) => `${database}.${table}`);
  const checks: readonly (readonly [string, boolean])[] = [
    ["statements", parsed.statements === 1],
    ["selects", parsed.selects === (kind === "select" ? 1 : 0)],
    ["kind", parsed.kind === kind],
    ["tables", kind !== "select" || sorted(said) === sorted(parsed.tables)],
    ["others", parsed.others.length === 0],
    ["functions", parsed.functions.every((name) => FUNCTIONS.has(name.toLowerCase()))],
    ["forms", parsed.forms.length === 0],
    ["where", parsed.where === tokens.some((token) => wordOf(token) === "where")],
    ["lost", lost(statement, parsed).length === 0],
  ];
  return checks.filter(([, holds]) => !holds).map(([name]) => name);
}
