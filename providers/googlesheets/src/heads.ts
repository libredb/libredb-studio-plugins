/**
 * The columns of sheets, tables and named ranges, sampled: the names of the header row and the type the 20 rows below
 * it agree on. Many heads go into one request, and at most two requests are sent for all of them, so that opening a
 * connection leaves the reads of the minute to its user.
 */
import type { ColumnSchema } from "@libredb/provider-sdk/calls";
import { type Rectangle, rangeOf } from "./a1";
import { MAX_CELLS } from "./blocks";
import { type JsonObject, MAX_ADDRESS, type Send } from "./client";
import { SheetsError } from "./errors";
import { type CellRow, GONE, readSheet } from "./grid";
import { columnNames, headedColumns, type HeaderText, headerTexts } from "./headers";
import { countOf, isObject, objectsOf } from "./json";
import type { Source } from "./metadata";
import { notGoogle } from "./refusals";
import { typeOf } from "./values";
import { MAX_COLUMNS, usualHeader } from "./view";

export interface Head {
  /** The row of `texts`, from 0; undefined for a named range, whose first row is a row of values. */
  readonly header: number | undefined;
  readonly left: number;
  /** What the header row says of each column. */
  readonly texts: readonly HeaderText[];
  readonly columns: readonly ColumnSchema[];
}

/** The heads that were read, by their source. */
export type Heads = ReadonlyMap<Source, Head>;

const SAMPLED_ROWS = 20;
const MAX_REQUESTS = 2;
/** The room of an address for its ranges, beside the host, the id and the mask. */
const MAX_RANGES_LENGTH = MAX_ADDRESS - 1_000;

/** The header row of a source and the rows below it that are sampled. */
export function headOf(source: Source): Rectangle {
  const { top, left, bottom, right, footer } = source;
  const rows = SAMPLED_ROWS + (usualHeader(source) === undefined ? 0 : 1);
  const end = Math.max(top + 1, bottom - (footer ? 1 : 0));
  return { top, left, bottom: Math.min(top + rows, end), right: Math.min(right, left + MAX_COLUMNS) };
}

const cellsOf = ({ top, left, bottom, right }: Rectangle): number => (bottom - top) * (right - left);
const lengthOf = (range: string): number => new URLSearchParams([["ranges", range]]).toString().length + 1;

/** The sources of each request, in their order; those behind the last request stay unread. */
export function planHeads(sources: readonly Source[]): readonly (readonly Source[])[] {
  const requests: Source[][] = [];
  let cells = 0;
  let length = 0;
  for (const source of sources) {
    const head = headOf(source);
    const [more, longer] = [cellsOf(head), lengthOf(rangeOf(source.title, head))];
    if (requests.length === 0 || cells + more > MAX_CELLS || length + longer > MAX_RANGES_LENGTH) {
      if (requests.length === MAX_REQUESTS) break;
      requests.push([]);
      cells = length = 0;
    }
    requests.at(-1)?.push(source);
    cells += more;
    length += longer;
  }
  return requests;
}

/** The one type of the filled cells of a column; "mixed" where they differ, and "empty" where none is filled. */
function sampledType(rows: readonly CellRow[], at: number): string {
  const types = new Set(rows.map((row) => typeOf(row[at])).filter((type) => type !== undefined));
  const [only, another] = types;
  if (another !== undefined) return "mixed";
  return only ?? "empty";
}

function headIn(source: Source, rows: readonly CellRow[]): Head {
  const { left } = source;
  const { right } = headOf(source);
  const header = usualHeader(source);
  const texts = headerTexts(header === undefined ? [] : (rows[0] ?? []), right - left);
  const sample = header === undefined ? rows : rows.slice(1);
  const headed = headedColumns(texts);
  const columns = columnNames(texts, left).flatMap((name, at): ColumnSchema[] => {
    const type = sampledType(sample, at);
    if (at >= headed && type === "empty") return [];
    return [{ name, type, nullable: true, isPrimary: false, provenance: "sampled" }];
  });
  return { header, left, texts, columns };
}

/** Sends one request for the heads of `sources`. */
export async function readHeadsOf(sources: readonly Source[], send: Send): Promise<Heads> {
  const ranges = sources.map((source) => rangeOf(source.title, headOf(source)));
  const body: JsonObject = await send({ operation: "heads", ranges });
  const sheets = new Map(
    objectsOf(body.sheets).map((sheet) => {
      if (!isObject(sheet.properties)) throw notGoogle();
      return [countOf(sheet.properties.sheetId), sheet] as const;
    }),
  );
  const ofSheet = Map.groupBy(sources, ({ sheetId }) => sheetId);
  const heads = new Map<Source, Head>();
  for (const [sheetId, own] of ofSheet) {
    const sheet = sheets.get(sheetId);
    // Another sheet has taken the title since the names were read.
    if (sheet === undefined) throw new SheetsError("query", GONE, { stale: true });
    const grid = readSheet(sheet, own.map(headOf));
    for (const source of own) heads.set(source, headIn(source, grid.rowsOf(headOf(source))));
  }
  return heads;
}

/** Reads as many heads as two requests take. */
export async function readHeads(sources: readonly Source[], send: Send): Promise<Heads> {
  const heads = new Map<Source, Head>();
  for (const request of planHeads(sources)) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, as Google advises for one spreadsheet.
    for (const [source, head] of await readHeadsOf(request, send)) heads.set(source, head);
  }
  return heads;
}
