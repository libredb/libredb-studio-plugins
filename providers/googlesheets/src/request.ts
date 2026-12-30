/**
 * The editor's text: one JSON object that names a sheet, a table or a named range, and which part of it is read. Which
 * rows of it are shown is Studio's page, so there is no member for one; and there is none for a filter, an order or a
 * sum, which Google's API has none of.
 *
 * Whatever this module does not take is refused before anything is sent. A refusal says what is taken, and never
 * repeats what was typed.
 */
import { parseChangesNumber, repeatsAKey } from "@libredb/provider-sdk/values";
import { type Rectangle, readRectangle } from "./a1";
import { refusesParse } from "./answer";
import { refusedBeforeSend } from "./errors";
import type { Show } from "./operations";

/** What a request can name; each is a kind of the tree. */
export const SOURCE_KINDS = ["sheet", "table", "range"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface SheetsRead {
  readonly kind: SourceKind;
  readonly name: string;
  /** The columns wanted, by the names a result shows, in their order. */
  readonly columns: readonly string[] | undefined;
  /** The row of the sheet that holds the names, counted from 1, and 0 for none. */
  readonly headerRow: number | undefined;
  readonly cells: Rectangle | undefined;
  readonly show: Show;
}

export const MAX_REQUEST_LENGTH = 100_000;
const MAX_DEPTH = 3;
const MAX_PARTS = 5_000;
const MAX_NAMES = 500;
/** More rows than any spreadsheet has. */
const MAX_ROW = 99_999_999;
const SHOWS: readonly unknown[] = ["values", "formulas", "text"] satisfies Show[];

const EXAMPLE = 'such as {"sheet": "Orders", "columns": ["Date", "Total"]}';
const TOO_LONG = `A request is at most ${MAX_REQUEST_LENGTH.toLocaleString("en-US")} characters.`;
const TOO_DEEP = `A request is one JSON object with texts, numbers and one list of names, ${EXAMPLE}.`;
const NOT_AN_OBJECT = `A request is one JSON object, ${EXAMPLE}.`;
const REPEATED = "A member of this request is written twice. Write it once.";
const ONE_SOURCE = 'A request has exactly one of "sheet", "table" and "range", with a name as the tree shows it.';
const TAKES =
  'A request takes "sheet", "table" or "range", and beside it "columns", "headerRow", "cells" and "show", and nothing else.';
const COLUMNS = `"columns" is a list of 1 to ${MAX_NAMES} different names, as the result shows them.`;
const HEADER_ROW = '"headerRow" is the number of the row of the sheet that holds the names, or 0 for none.';
const HEADER_OF_TABLE = 'A table has its own header row, so "headerRow" goes with "sheet" and "range" alone.';
const CELLS = '"cells" is a rectangle without a sheet\'s name, such as "B5:H200", "B:H" or "B5:H".';
const CELLS_OF_SHEET = '"cells" goes with "sheet" alone.';
const SHOW = '"show" is "values", "formulas" or "text".';

type Members = Readonly<Record<string, unknown>>;

function parsed(text: string): Members {
  if (text.length > MAX_REQUEST_LENGTH) throw refusedBeforeSend(TOO_LONG);
  if (refusesParse(text, { maxParts: MAX_PARTS, maxDepth: MAX_DEPTH }) !== null) throw refusedBeforeSend(TOO_DEEP);
  let request: unknown;
  try {
    request = JSON.parse(text);
  } catch {
    // The parser's message quotes the text, so it goes no further.
    throw refusedBeforeSend(NOT_AN_OBJECT);
  }
  if (typeof request !== "object" || request === null || Array.isArray(request)) throw refusedBeforeSend(NOT_AN_OBJECT);
  if (repeatsAKey(text)) throw refusedBeforeSend(REPEATED);
  if (parseChangesNumber(text)) throw refusedBeforeSend(HEADER_ROW);
  return request as Members;
}

function columnsOf(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const isList = Array.isArray(value) && value.length > 0 && value.length <= MAX_NAMES;
  if (!isList || !value.every((name) => typeof name === "string") || new Set(value).size !== value.length) {
    throw refusedBeforeSend(COLUMNS);
  }
  return value as readonly string[];
}

function headerRowOf(value: unknown, kind: SourceKind): number | undefined {
  if (value === undefined) return undefined;
  if (kind === "table") throw refusedBeforeSend(HEADER_OF_TABLE);
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_ROW) {
    throw refusedBeforeSend(HEADER_ROW);
  }
  return value as number;
}

function cellsOf(value: unknown, kind: SourceKind): Rectangle | undefined {
  if (value === undefined) return undefined;
  if (kind !== "sheet") throw refusedBeforeSend(CELLS_OF_SHEET);
  const rectangle = typeof value === "string" ? readRectangle(value) : undefined;
  if (rectangle === undefined) throw refusedBeforeSend(CELLS);
  return rectangle;
}

export function readRequest(text: string): SheetsRead {
  const { sheet, table, range, columns, headerRow, cells, show = "values", ...others } = parsed(text);
  if (Object.keys(others).length > 0) throw refusedBeforeSend(TAKES);
  const stated = Object.entries({ sheet, table, range }).filter(([, name]) => name !== undefined);
  const [kind, name] = stated[0] ?? [];
  if (stated.length !== 1 || typeof name !== "string" || name === "") throw refusedBeforeSend(ONE_SOURCE);
  if (!SHOWS.includes(show)) throw refusedBeforeSend(SHOW);
  return {
    kind: kind as SourceKind,
    name,
    columns: columnsOf(columns),
    headerRow: headerRowOf(headerRow, kind as SourceKind),
    cells: cellsOf(cells, kind as SourceKind),
    show: show as Show,
  };
}
