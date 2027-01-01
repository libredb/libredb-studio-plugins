/** The JSON of the protocol: the rows of a SELECT, read as they come, and the one answer of an ASK. */
import { jsonListReader } from "@libredb/provider-sdk/net";
import { type Tail, wordsBehindJson } from "./broken-end";
import { notSparql, SparqlError } from "./errors";
import { checkRowSize, type RowParser } from "./rows";
import { columnType, typeOf, valueOf } from "./terms";

const MAX_REST_MIB = 4;
const MAX_COLUMNS = 1_000;
const REST_TOO_LARGE = `What stands beside the rows of this answer is larger than ${MAX_REST_MIB} MiB, the most this provider reads.`;
const TOO_MANY_COLUMNS = `The query has more than ${MAX_COLUMNS.toLocaleString("en-US")} variables, the most this provider shows. Name the ones to read.`;
const NO_VARIABLE = "The query names no variable, so its rows hold nothing.";

/** The values of one row by their variables. */
export type Binding = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Binding =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The variables that `head`, the text of an answer without its rows, names, each once. */
function variablesOf(head: string): readonly string[] {
  const body = jsonOf(head);
  const vars = isRecord(body) && isRecord(body.head) ? body.head.vars : undefined;
  if (!Array.isArray(vars) || !vars.every((name) => typeof name === "string")) throw notSparql();
  const names: readonly string[] = [...new Set<string>(vars)];
  if (names.length === 0) throw new SparqlError("query", NO_VARIABLE);
  if (names.length > MAX_COLUMNS) throw new SparqlError("byte-budget-refusal", TOO_MANY_COLUMNS);
  return names;
}

/** The whole rows at the start of `list`, a list's text that stops being JSON somewhere. */
function wholeRows(list: string): unknown[] {
  const words = wordsBehindJson(list);
  const json = words === undefined ? list : list.slice(0, list.lastIndexOf(words));
  for (let end = json.lastIndexOf("}"), tries = 0; end !== -1 && tries < 4; end = json.lastIndexOf("}", end - 1)) {
    const rows = jsonOf(`${json.slice(0, end + 1)}]`);
    if (Array.isArray(rows)) return rows;
    tries += 1;
  }
  return [];
}

class BindingsParser implements RowParser<Binding> {
  broken = false;
  private variables: readonly string[] | undefined;
  private readonly reader = jsonListReader(["results", "bindings"], (text) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      this.broken = true;
      return wholeRows(text);
    }
  });

  get ready(): boolean {
    return this.variables !== undefined;
  }

  take(part: Buffer): readonly Binding[] {
    let rows: unknown[] = [];
    try {
      rows = this.reader.take(part);
    } catch {
      this.broken = true;
    }
    checkRowSize(this.reader.unfinished);
    if (this.reader.rest > MAX_REST_MIB * 1_048_576) throw new SparqlError("byte-budget-refusal", REST_TOO_LARGE);
    if (this.variables === undefined) {
      const head = this.reader.head();
      if (head !== null) this.variables = variablesOf(head);
    }
    if (!rows.every(isRecord)) throw notSparql();
    return rows;
  }

  end(): readonly Binding[] {
    const body = jsonOf(this.reader.end() ?? "");
    if (body === undefined) this.broken = true;
    else if (this.variables === undefined) throw notSparql();
    return [];
  }

  columns(first: readonly Binding[]) {
    return (this.variables ?? []).map((name) => ({
      name,
      type: columnType(first.map((row) => (Object.hasOwn(row, name) ? typeOf(row[name]) : undefined))),
    }));
  }

  cells(row: Binding) {
    return (this.variables ?? []).map((name) => (Object.hasOwn(row, name) ? valueOf(row[name]) : null));
  }

  wordsIn(tail: Tail): string | undefined {
    const text = tail.text();
    if (this.variables === undefined && !(tail.isWhole && text.trimStart().startsWith("{"))) throw notSparql();
    return wordsBehindJson(text);
  }
}

/** The parser of the answer to a SELECT. */
export const bindingsParser = (): RowParser<Binding> => new BindingsParser();

/** The boolean that `text`, the answer to an ASK, holds. */
export function answerOfAsk(text: string): boolean {
  const body = jsonOf(text);
  if (!isRecord(body) || typeof body.boolean !== "boolean") throw notSparql();
  return body.boolean;
}

/** An answer to a SELECT of the package's own, read whole: its rows, each the texts of its values by their variables. */
export function rowsOfText(text: string): readonly Readonly<Record<string, string>>[] {
  const body = jsonOf(text);
  const rows = isRecord(body) && isRecord(body.results) ? body.results.bindings : undefined;
  if (!Array.isArray(rows) || !rows.every(isRecord)) throw notSparql();
  return rows.map((row) => {
    const texts = Object.entries(row).map(([name, term]) => [name, isRecord(term) ? term.value : undefined] as const);
    return Object.fromEntries(texts.filter((each): each is [string, string] => typeof each[1] === "string"));
  });
}
