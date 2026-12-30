/**
 * What a spreadsheet holds: its sheets, tables and named ranges, each as a rectangle of one sheet in grid numbers. All
 * requests for cells are built from these numbers and the sheet's title, never from a name of a table or a range, so
 * a name cannot be read as another place.
 *
 * A session holds it for 60 seconds, with the columns that were sampled for it (heads.ts), so the tree, a click and a
 * page cost one read together.
 */
import type { Rectangle } from "./a1";
import type { JsonObject } from "./client";
import { countOf, isObject, objectsOf, textOf } from "./json";
import { notGoogle } from "./refusals";
import type { SourceKind } from "./request";

/** Something of the spreadsheet that is read as a table. */
export interface Source extends Rectangle {
  readonly kind: SourceKind;
  readonly name: string;
  readonly sheetId: number;
  /** The title of its sheet. */
  readonly title: string;
  /** The grid of its sheet. */
  readonly gridRows: number;
  readonly gridColumns: number;
  readonly hidden: boolean;
  /** Whether its last row is a table's footer. */
  readonly footer: boolean;
}

export interface Spreadsheet {
  /** Sheets in the spreadsheet's order, then tables and named ranges by name, at most `MAX_SOURCES` together. */
  readonly sources: readonly Source[];
  /** How many of each kind there are, the ones past the bound among them. */
  readonly found: Readonly<Record<SourceKind, number>>;
  readonly hiddenSheets: number;
  /** Sheets that hold no grid: a chart, or data of a connected source. */
  readonly unreadSheets: number;
  readonly gridCells: number;
  readonly locale: string | undefined;
  readonly timeZone: string | undefined;
}

export const MAX_SOURCES = 20_000;
/** A language and a zone as Google names them; anything else is left out of the overview. */
const LOCALE = /^[A-Za-z]{2,3}(?:_[A-Za-z0-9]{2,8}){0,2}$/;
const TIME_ZONE = /^[A-Za-z][\w+/-]{0,63}$/;

interface Grid {
  readonly sheetId: number;
  readonly title: string;
  readonly gridRows: number;
  readonly gridColumns: number;
  readonly hidden: boolean;
}

/** A range of the API cut to the grid, or undefined where nothing of it is in the grid. */
export function rectangleOf(range: JsonObject, { gridRows, gridColumns }: Pick<Grid, "gridRows" | "gridColumns">) {
  const rectangle: Rectangle = {
    top: countOf(range.startRowIndex),
    left: countOf(range.startColumnIndex),
    bottom: Math.min(countOf(range.endRowIndex, gridRows), gridRows),
    right: Math.min(countOf(range.endColumnIndex, gridColumns), gridColumns),
  };
  return rectangle.top < rectangle.bottom && rectangle.left < rectangle.right ? rectangle : undefined;
}

function rangeIn(value: unknown, grids: ReadonlyMap<number, Grid>): (Grid & Rectangle) | undefined {
  if (!isObject(value)) throw notGoogle();
  const grid = grids.get(countOf(value.sheetId));
  const rectangle = grid === undefined ? undefined : rectangleOf(value, grid);
  return grid === undefined || rectangle === undefined ? undefined : { ...grid, ...rectangle };
}

const hasFooter = (rowsProperties: unknown): boolean =>
  isObject(rowsProperties) && rowsProperties.footerColorStyle !== undefined;

/**
 * Whether an answer with cells has a table or a named range where `source` has it; undefined where the answer does not
 * name it. A row typed below a table makes the table longer and leaves the grid as it was, so its own range alone tells.
 */
export function standsAs(source: Source, body: JsonObject, sheet: JsonObject): boolean | undefined {
  const stated = objectsOf(source.kind === "table" ? sheet.tables : body.namedRanges);
  const own = stated.find(({ name }) => name === source.name);
  if (own === undefined) return undefined;
  const place = rangeIn(own.range, new Map([[source.sheetId, source]]));
  return (
    place !== undefined &&
    place.top === source.top &&
    place.left === source.left &&
    place.bottom === source.bottom &&
    place.right === source.right &&
    hasFooter(own.rowsProperties) === source.footer
  );
}

const byName = (left: Source, right: Source): number => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

/** The first of each name: a request names its source by it. */
function named(sources: readonly Source[]): readonly Source[] {
  const seen = new Map<string, Source>();
  for (const source of sources) if (!seen.has(source.name)) seen.set(source.name, source);
  return [...seen.values()];
}

/** Reads the answer to `about`. */
export function readSpreadsheet(body: JsonObject): Spreadsheet {
  const grids = new Map<number, Grid>();
  const ordered: { readonly index: number; readonly source: Source }[] = [];
  const tables: Source[] = [];
  let unreadSheets = 0;
  for (const { properties, tables: held } of objectsOf(body.sheets)) {
    if (!isObject(properties)) throw notGoogle();
    const { sheetType = "GRID", gridProperties } = properties;
    if (sheetType !== "GRID") {
      unreadSheets += 1;
      continue;
    }
    if (!isObject(gridProperties)) throw notGoogle();
    const grid: Grid = {
      sheetId: countOf(properties.sheetId),
      title: textOf(properties.title),
      gridRows: countOf(gridProperties.rowCount),
      gridColumns: countOf(gridProperties.columnCount),
      hidden: properties.hidden === true,
    };
    if (grid.gridRows === 0 || grid.gridColumns === 0 || grids.has(grid.sheetId)) throw notGoogle();
    grids.set(grid.sheetId, grid);
    const whole = { top: 0, left: 0, bottom: grid.gridRows, right: grid.gridColumns };
    ordered.push({
      index: countOf(properties.index),
      source: { ...grid, ...whole, kind: "sheet", name: grid.title, footer: false },
    });
    for (const { name, range, rowsProperties } of objectsOf(held)) {
      const place = rangeIn(range, grids);
      if (place === undefined) continue;
      tables.push({ ...place, kind: "table", name: textOf(name), footer: hasFooter(rowsProperties) });
    }
  }
  const ranges = objectsOf(body.namedRanges).flatMap(({ name, range }): Source[] => {
    const place = rangeIn(range, grids);
    return place === undefined ? [] : [{ ...place, kind: "range", name: textOf(name), footer: false }];
  });
  const sheets = named(ordered.sort((left, right) => left.index - right.index).map(({ source }) => source));
  const [shownTables, shownRanges] = [named(tables.sort(byName)), named(ranges.sort(byName))];
  const properties = isObject(body.properties) ? body.properties : {};
  const formed = (value: unknown, form: RegExp) => (typeof value === "string" && form.test(value) ? value : undefined);
  return {
    sources: [...sheets, ...shownTables, ...shownRanges].slice(0, MAX_SOURCES),
    found: { sheet: sheets.length, table: shownTables.length, range: shownRanges.length },
    hiddenSheets: sheets.filter(({ hidden }) => hidden).length,
    unreadSheets,
    gridCells: sheets.reduce((sum, { gridRows, gridColumns }) => sum + gridRows * gridColumns, 0),
    locale: formed(properties.locale, LOCALE),
    timeZone: formed(properties.timeZone, TIME_ZONE),
  };
}

export const findSource = ({ sources }: Spreadsheet, kind: SourceKind, name: string): Source | undefined =>
  sources.find((source) => source.kind === kind && source.name === name);
