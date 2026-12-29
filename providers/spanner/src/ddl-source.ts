/**
 * What the DDL of a database says of one object: the statement that makes it, a table's indexes with it, and the pairs
 * of a foreign key of several columns, which the DDL states in the order of the key. Every statement is read by its
 * tokens and never searched as text, so a name in a comment or in a default is not taken for the object.
 */
import type { Dialect } from "./connection-options";
import { isMark, isWord, readTokens, type Token } from "./statement-reader";

/** The kinds of the tree, by the words their statement has behind `CREATE`. */
const KIND_WORDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  table: ["TABLE"],
  view: ["VIEW"],
  "property-graph": ["PROPERTY", "GRAPH"],
  "change-stream": ["CHANGE", "STREAM"],
  sequence: ["SEQUENCE"],
  model: ["MODEL"],
  function: ["FUNCTION"],
});
const INDEX_WORDS: ReadonlySet<string> = new Set(["UNIQUE", "NULL_FILTERED", "SEARCH", "VECTOR"]);

/** An object's address: its schema, empty for GoogleSQL's unnamed one, and its name. */
export interface Address {
  readonly schema: string;
  readonly name: string;
}

export interface ForeignKeyPair {
  readonly column: string;
  readonly referenced: string;
}

export interface ForeignKeyClause {
  readonly name: string | undefined;
  readonly target: Address;
  readonly pairs: readonly ForeignKeyPair[];
}

const isPart = (token: Token | undefined): token is Token => token?.kind === "word" || token?.kind === "name";

class Cursor {
  at = 0;

  constructor(
    readonly tokens: readonly Token[],
    private readonly dialect: Dialect,
  ) {}

  /** Passes over `words` where they stand here, all of them. */
  skip(...words: readonly string[]): boolean {
    if (!words.every((word, ahead) => isWord(this.tokens[this.at + ahead], word))) return false;
    this.at += words.length;
    return true;
  }

  /** The text of a name: in PostgreSQL's dialect one without quotes is in small letters. */
  private nameOf({ kind, value }: Token): string {
    return kind === "word" && this.dialect === "p" ? value.toLowerCase() : value;
  }

  address(): Address | undefined {
    const parts: string[] = [];
    for (;;) {
      const token = this.tokens[this.at];
      if (!isPart(token)) return undefined;
      parts.push(...(this.dialect === "g" ? this.nameOf(token).split(".") : [this.nameOf(token)]));
      this.at += 1;
      if (!isMark(this.tokens[this.at], ".")) break;
      this.at += 1;
    }
    const name = parts.pop() ?? "";
    return { schema: parts.join(".") || (this.dialect === "p" ? "public" : ""), name };
  }

  /** The names of a bracket that holds names and commas alone. */
  names(): readonly string[] | undefined {
    if (!isMark(this.tokens[this.at], "(")) return undefined;
    const names: string[] = [];
    for (let at = this.at + 1; ; at += 2) {
      const token = this.tokens[at];
      if (!isPart(token)) return undefined;
      names.push(this.nameOf(token));
      if (isMark(this.tokens[at + 1], ")")) {
        this.at = at + 2;
        return names;
      }
      if (!isMark(this.tokens[at + 1], ",")) return undefined;
    }
  }
}

/** An address as one text; GoogleSQL takes a name in either letter case for the same one. */
function keyOf({ schema, name }: Address, dialect: Dialect): string {
  const key = JSON.stringify([schema, name]);
  return dialect === "g" ? key.toLowerCase() : key;
}

const isSame = (one: Address | undefined, other: Address, dialect: Dialect): boolean =>
  one !== undefined && keyOf(one, dialect) === keyOf(other, dialect);

function made(
  statement: string,
  kind: string,
  dialect: Dialect,
): { readonly cursor: Cursor; readonly address?: Address } {
  const cursor = new Cursor(readTokens(statement, dialect).tokens, dialect);
  if (!cursor.skip("CREATE")) return { cursor };
  cursor.skip("OR", "REPLACE");
  if (!cursor.skip(...(KIND_WORDS[kind] ?? [""]))) return { cursor };
  cursor.skip("IF", "NOT", "EXISTS");
  const address = cursor.address();
  return address === undefined ? { cursor } : { cursor, address };
}

/** The table an index is made on, or nothing for any other statement. */
function indexed(statement: string, dialect: Dialect): Address | undefined {
  const cursor = new Cursor(readTokens(statement, dialect).tokens, dialect);
  if (!cursor.skip("CREATE")) return undefined;
  while (INDEX_WORDS.has(cursor.tokens[cursor.at]?.value.toUpperCase() ?? "")) cursor.at += 1;
  if (!cursor.skip("INDEX")) return undefined;
  cursor.skip("IF", "NOT", "EXISTS");
  if (cursor.address() === undefined || !cursor.skip("ON")) return undefined;
  return cursor.address();
}

/** The statements that make the object, the ones of its indexes behind a table's; empty where the DDL has none. */
export function statementsOf(
  statements: readonly string[],
  kind: string,
  address: Address,
  dialect: Dialect,
): readonly string[] {
  const own = statements.filter((statement) => isSame(made(statement, kind, dialect).address, address, dialect));
  if (kind !== "table" || own.length === 0) return own;
  return [...own, ...statements.filter((statement) => isSame(indexed(statement, dialect), address, dialect))];
}

/** The foreign keys of every table the DDL makes, each with its columns in the order of the key, read once for all. */
export function foreignKeysIn(
  statements: readonly string[],
  dialect: Dialect,
): (table: Address) => readonly ForeignKeyClause[] {
  const byTable = new Map<string, readonly ForeignKeyClause[]>();
  for (const statement of statements) {
    const { cursor, address } = made(statement, "table", dialect);
    if (address !== undefined) byTable.set(keyOf(address, dialect), clausesOf(cursor));
  }
  return (table) => byTable.get(keyOf(table, dialect)) ?? [];
}

/** The clauses behind a table's name. */
function clausesOf(cursor: Cursor): readonly ForeignKeyClause[] {
  const clauses: ForeignKeyClause[] = [];
  let name: string | undefined;
  while (cursor.at < cursor.tokens.length) {
    if (cursor.skip("CONSTRAINT")) name = cursor.address()?.name;
    else if (cursor.skip("FOREIGN", "KEY")) {
      const columns = cursor.names();
      const target = cursor.skip("REFERENCES") ? cursor.address() : undefined;
      const referenced = cursor.names();
      if (columns !== undefined && target !== undefined && referenced?.length === columns.length) {
        const pairs = columns.map((column, at) => ({ column, referenced: referenced[at] as string }));
        clauses.push({ name, target, pairs });
      }
      name = undefined;
    } else {
      cursor.at += 1;
      name = undefined;
    }
  }
  return clauses;
}
