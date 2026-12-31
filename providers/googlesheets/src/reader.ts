/**
 * One reading of a sheet, a table or a named range, block by block. Every row is a place in the sheet: the rows of a
 * block follow those of the one before it, a row without a value stands between the filled ones around it, and those
 * behind the last filled one are left out.
 *
 * People edit while others read, and the API names no version of a spreadsheet. What can be seen of that is looked for
 * in each block: a header row that changed ends the reading as a failure, and a grid of another size is told.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { type Rectangle, rangeOf, rectangleName } from "./a1";
import { fewerRows, MAX_EMPTY_BLOCKS, MAX_REQUESTS, rowsToAsk } from "./blocks";
import type { JsonObject, Send } from "./client";
import { SheetsError } from "./errors";
import { type CellRow, GONE, type Grid, onlySheet, readSheet } from "./grid";
import { columnNames, headedColumns, type HeaderText, headerTexts } from "./headers";
import { findSource, type Source, standsAs } from "./metadata";
import { Notices } from "./notices";
import type { RefreshingValue } from "./refresh";
import type { SheetsRead } from "./request";
import type { Held } from "./spreadsheets";
import { faultOf, shownOf, type Value } from "./values";
import { type View, viewOf } from "./view";

const NO_SOURCE = {
  sheet: "The spreadsheet has no sheet of this name.",
  table: "The spreadsheet has no table of this name.",
  range: "The spreadsheet has no named range of this name.",
} as const;
const HEADER_CHANGED = "The header row changed while this result was read. Run the request again.";
const PLACE_CHANGED = "The sheet changed while this result was read. Run the request again.";
const ROWS_CHANGED = "The number of rows changed while this result was read. Rows may be missing or appear twice.";
const COLUMNS_CHANGED =
  "The number of columns changed while this result was read. Values may stand under the name of another column.";
const PLACE_MOVED =
  "The table or the named range was moved or changed its size while this result was read. Rows may be missing or appear twice.";
const ROW_TOO_LARGE =
  'One row of this sheet is larger than 32 MiB, the most one request may take. Name fewer columns in "columns".';
const FOOTER = "The table's footer row is not shown.";

const failed = (sentence: string) => new SheetsError("query", sentence);
const isStale = (error: unknown): boolean => error instanceof SheetsError && error.facts.stale === true;

export interface ReaderInput {
  readonly request: SheetsRead;
  readonly offset: number;
  /** The most rows wanted, or undefined for all of them. */
  readonly limit: number | undefined;
  readonly send: Send;
  readonly spreadsheets: RefreshingValue<Held>;
  /** The signal of the run with the time it has left. */
  readonly signal: () => AbortSignal;
  /** What the first page of this result was read from; undefined where that is not known. */
  readonly before: Shape | undefined;
}

/** The size of the grid that is read, and the place in it of a table or a named range. */
export interface Shape {
  readonly rows: number;
  readonly columns: number;
  readonly place: string;
}

export interface Part {
  readonly rows: readonly (readonly Value[])[];
  /** The columns these rows are the first to have a value in. */
  readonly newColumns: readonly Column[];
  readonly done: boolean;
}

/** What is read: a view, the columns of it that are asked for, and what the header row says of them. */
interface Plan {
  readonly view: View;
  readonly left: number;
  readonly right: number;
  /** The names of the columns from `left` on. */
  readonly names: readonly string[];
  /** The columns that are shown whatever stands in them, counted from `left`, in the order of the result. */
  readonly shown: readonly number[];
  /** Whether a column that is not among them is shown once a value stands in it. */
  readonly widens: boolean;
  readonly texts: readonly HeaderText[];
}

interface Block {
  readonly grid: Grid;
  readonly rows: Rectangle;
  /** Whether a table or a named range stands where it is read; undefined where the answer does not say. */
  readonly stands: boolean | undefined;
}

const sameTexts = (one: readonly HeaderText[], other: readonly HeaderText[]): boolean =>
  one.length === other.length && one.every((text, at) => text === other[at]);

const headerRectangle = (header: number, left: number, right: number): Rectangle => ({
  top: header,
  left,
  bottom: header + 1,
  right,
});

export class SheetReader {
  readonly notices = new Notices();
  /** The columns of the result so far. */
  readonly columns: Column[] = [];
  /** Whether a bound of the package's own ended the rows. */
  bounded = false;
  /** What is read, as it was when this reading began. */
  shape: Shape = { rows: 0, columns: 0, place: "" };
  /** The rows handed out, once all of them were. */
  rowCount: number | undefined;

  private plan!: Plan;
  /** The place of each column of the result, counted from the plan's left. */
  private places: number[] = [];
  private from = 0;
  private bottom = 0;
  private first: Block | undefined;
  /** The rows without a value behind the last filled one, not handed out yet. */
  private pending = 0;
  private emptyBlocks = 0;
  private requests = 0;
  private most = Number.POSITIVE_INFINITY;
  private handed = 0;

  constructor(private readonly input: ReaderInput) {}

  /**
   * Finds the source and reads the first block. What the session holds of the spreadsheet may be up to a minute old:
   * where the answer does not fit it, it is asked for anew and the block once more.
   */
  async open(): Promise<void> {
    for (let again = false; ; again = true) {
      // oxlint-disable-next-line no-await-in-loop -- the second attempt follows from what the first one met.
      if (await this.begin(again)) return;
    }
  }

  /** The rows that follow, at least one unless none is left. */
  async next(): Promise<Part> {
    for (;;) {
      if (this.isEnded()) return this.ended([], []);
      // oxlint-disable-next-line no-await-in-loop -- each block goes on where the one before it ended.
      const block = this.first ?? (await this.read());
      this.first = undefined;
      if (block === undefined) continue;
      const { rows, newColumns } = this.take(block);
      if (rows.length === 0) continue;
      return this.isEnded() ? this.ended(rows, newColumns) : { rows, newColumns, done: false };
    }
  }

  private get wanted(): number {
    return (this.input.limit ?? Number.POSITIVE_INFINITY) - this.handed;
  }

  private async begin(again: boolean): Promise<boolean> {
    const { request, offset, spreadsheets } = this.input;
    const { view, held } = await this.locate();
    const lookAgain = (): false => {
      spreadsheets.forget(held);
      return false;
    };
    try {
      const plan = await this.planOf(view, again ? undefined : held);
      this.plan = plan;
      this.from = Math.min(view.top + offset, view.bottom);
      this.bottom = view.bottom;
      // One that was too large is asked for again with fewer rows; the merged areas come with it.
      do this.first = await this.read(true);
      while (this.first === undefined);
      const { grid, rows, stands } = this.first;
      const { source } = view;
      // Where the answer does not name it, the place a fresh answer gave is taken.
      if (again ? stands === false : stands !== true) {
        if (again) throw failed(PLACE_CHANGED);
        return lookAgain();
      }
      if (!sameTexts(this.textsIn(grid), plan.texts) && request.columns !== undefined) {
        if (again) throw failed(HEADER_CHANGED);
        return lookAgain();
      }
      const moved = source.kind !== "sheet" && grid.rows !== source.gridRows;
      if (!again && (moved || grid.columns !== source.gridColumns)) return lookAgain();
      this.shape = {
        rows: grid.rows,
        columns: grid.columns,
        place: source.kind === "sheet" ? "" : rectangleName(source),
      };
      const { before = this.shape } = this.input;
      if (moved || before.rows !== grid.rows) this.notices.say(ROWS_CHANGED);
      if (grid.columns !== source.gridColumns || before.columns !== grid.columns) this.notices.say(COLUMNS_CHANGED);
      if (before.place !== this.shape.place) this.notices.say(PLACE_MOVED);
      this.resize(grid.rows);
      if (rows.top === rows.bottom) {
        // Nothing but the header row was asked for, and the grid may have grown past the end that was known.
        this.first = undefined;
        this.from = Math.min(view.top + offset, this.bottom);
      }
      this.settle(this.textsIn(grid));
      this.notices.setMerges(grid.merges);
      return true;
    } catch (error) {
      if (!isStale(error)) throw error;
      if (again) throw failed(GONE);
      return lookAgain();
    }
  }

  /** The view of the request, by what the session holds, and by a fresh answer where that has no place for it. */
  private async locate(): Promise<{ readonly view: View; readonly held: Held }> {
    const { request, spreadsheets, signal } = this.input;
    const known = spreadsheets.held();
    const held = await spreadsheets.get(signal());
    try {
      const source = findSource(held.spreadsheet, request.kind, request.name);
      if (source === undefined) throw failed(`${NO_SOURCE[request.kind]} Refresh the tree.`);
      return { view: viewOf(request, source), held };
    } catch (error) {
      if (known !== held) throw error;
      spreadsheets.forget(held);
      return this.locate();
    }
  }

  /** Which columns are read, and by what names. */
  private async planOf(view: View, held: Held | undefined): Promise<Plan> {
    const { left, right, header, source } = view;
    const { columns } = this.input.request;
    const whole = { view, left, right, names: [], shown: [], widens: true, texts: [] };
    if (columns === undefined) return whole;
    const width = right - left;
    const head = held?.heads.held()?.get(source);
    const from = left - (head?.left ?? 0);
    const isHeld = head !== undefined && head.header === header && from + width <= head.texts.length;
    const look = async () => this.headerOf(view);
    let texts = header === undefined ? headerTexts([], width) : undefined;
    texts ??= isHeld ? head.texts.slice(from, from + width) : await look();
    let places = this.placesOf(columns, columnNames(texts, left));
    if (places.includes(-1) && header !== undefined && isHeld) {
      // A column that was added since the head was read.
      texts = await look();
      places = this.placesOf(columns, columnNames(texts, left));
    }
    if (places.includes(-1)) throw failed(this.noColumn(header));
    const [first, last] = [Math.min(...places), Math.max(...places)];
    return {
      view,
      left: left + first,
      right: left + last + 1,
      names: columnNames(texts, left).slice(first, last + 1),
      shown: places.map((place) => place - first),
      widens: false,
      texts: texts.slice(first, last + 1),
    };
  }

  private placesOf(columns: readonly string[], names: readonly string[]): readonly number[] {
    const byName = new Map(names.map((name, at) => [name, at]));
    return columns.map((name) => byName.get(name) ?? -1);
  }

  private noColumn(header: number | undefined): string {
    if (header === undefined) return 'Without a header row the names in "columns" are the letters of columns.';
    const row = `Row ${header + 1} is read as the header`;
    const sentence = 'The header row has no column with one of the names in "columns".';
    return this.input.request.kind === "table"
      ? `${sentence} ${row}.`
      : `${sentence} ${row}; "headerRow" names another.`;
  }

  /** Reads the header row of a view alone. */
  private async headerOf({ header = 0, left, right, source }: View): Promise<readonly HeaderText[]> {
    const rectangle = headerRectangle(header, left, right);
    const { grid } = await this.ask(source, [rectangle], false);
    return headerTexts(grid.rowsOf(rectangle)[0] ?? [], right - left);
  }

  /** Asks for rectangles of the source's sheet, and for the place of a table or a named range beside them. */
  private async ask(
    source: Source,
    rectangles: readonly Rectangle[],
    isFirst: boolean,
  ): Promise<Pick<Block, "grid" | "stands">> {
    const { send, request } = this.input;
    this.requests += 1;
    const ranges = rectangles.map((rectangle) => rangeOf(source.title, rectangle));
    const place = source.kind === "sheet" ? {} : { place: source.kind };
    const body: JsonObject = await send({ operation: "block", ranges, show: request.show, merges: isFirst, ...place });
    const sheet = onlySheet(body, source.sheetId);
    const stands = source.kind === "sheet" || standsAs(source, body, sheet);
    return { grid: readSheet(sheet, rectangles), stands };
  }

  /** The header texts of a block in the columns that are read. */
  private textsIn(grid: Grid): readonly HeaderText[] {
    const { view, left, right } = this.plan;
    if (view.header === undefined) return headerTexts([], right - left);
    return headerTexts(grid.rowsOf(headerRectangle(view.header, left, right))[0] ?? [], right - left);
  }

  /** Takes the names of the columns from the first block. */
  private settle(texts: readonly HeaderText[]): void {
    const { plan } = this;
    if (plan.widens) {
      const shown = Array.from({ length: headedColumns(texts) }, (_, at) => at);
      this.plan = { ...plan, texts, names: columnNames(texts, plan.left), shown };
    }
    this.places = [...this.plan.shown];
    for (const place of this.places) this.columns.push({ name: this.plan.names[place] as string });
  }

  /** Ends the view where the grid now does. */
  private resize(gridRows: number): void {
    this.bottom = Math.max(this.from, Math.min(this.plan.view.end, gridRows));
  }

  /** Reads the next block; undefined where its answer was too large, so the next one asks for fewer rows. */
  private async read(isFirst = false): Promise<Block | undefined> {
    const { view, left, right } = this.plan;
    const { header, source } = view;
    const { limit } = this.input;
    const width = right - left;
    const place = { from: this.from, bottom: this.bottom, width, hasHeader: header !== undefined, most: this.most };
    // Behind the page's own rows only the next filled one is looked for, which may be far.
    const wanted = limit === undefined || !isFirst ? undefined : this.wanted;
    const asked = place.from >= place.bottom ? 0 : rowsToAsk({ ...place, wanted });
    const rows: Rectangle = { top: this.from, left, bottom: this.from + asked, right };
    const rectangles = [
      ...(header === undefined ? [] : [headerRectangle(header, left, right)]),
      ...(asked === 0 ? [] : [rows]),
    ];
    // A page behind the end of a view without a header row: the first row is asked for, for the size of the grid.
    if (rectangles.length === 0) rectangles.push({ top: view.top, left, bottom: view.top + 1, right });
    let answer: Pick<Block, "grid" | "stands">;
    try {
      answer = await this.ask(source, rectangles, isFirst);
    } catch (error) {
      if (error instanceof SheetsError && error.facts.tooLarge === true) {
        const fewer = fewerRows(Math.max(1, asked));
        if (fewer === undefined) throw new SheetsError("byte-budget-refusal", ROW_TOO_LARGE);
        this.most = fewer;
        return undefined;
      }
      if (isFirst || !isStale(error)) throw error;
      await this.relocate();
      return undefined;
    }
    if (!isFirst) this.compare(answer);
    return { ...answer, rows };
  }

  /** Holds a later block against the first one. */
  private compare({ grid, stands }: Pick<Block, "grid" | "stands">): void {
    if (!sameTexts(this.textsIn(grid), this.plan.texts)) throw failed(HEADER_CHANGED);
    if (stands === false) this.notices.say(PLACE_MOVED);
    if (grid.columns !== this.shape.columns) this.notices.say(COLUMNS_CHANGED);
    if (grid.rows === this.shape.rows) return;
    this.notices.say(ROWS_CHANGED);
    this.resize(grid.rows);
  }

  /** Finds the view again after Google knew no such place: the sheet was renamed, or it has fewer rows by now. */
  private async relocate(): Promise<void> {
    const { spreadsheets } = this.input;
    const before = this.plan.view;
    const known = spreadsheets.held();
    if (known !== undefined) spreadsheets.forget(known);
    const { view } = await this.locate();
    const { source } = view;
    const isSame =
      source.sheetId === before.source.sheetId &&
      view.header === before.header &&
      view.top === before.top &&
      view.left === before.left &&
      view.right === before.right;
    // The same place refused a second time would be asked for without an end.
    if (!isSame || source.gridRows >= this.shape.rows) throw failed(PLACE_CHANGED);
    this.plan = { ...this.plan, view };
    this.notices.say(ROWS_CHANGED);
    this.resize(source.gridRows);
  }

  /** Turns a block into the rows that can be handed out now. */
  private take({ grid, rows: { top, left, bottom } }: Block): Pick<Part, "rows" | "newColumns"> {
    const { show } = this.input.request;
    const read = bottom === top ? [] : grid.rowsOf({ top, left, bottom, right: this.plan.right });
    this.from = bottom;
    const isFilled = (row: CellRow): boolean =>
      this.plan.widens
        ? row.some((cell) => shownOf(cell, show) !== null)
        : this.places.some((place) => shownOf(row[place], show) !== null);
    const last = read.findLastIndex(isFilled);
    if (last === -1) {
      this.pending += bottom - top;
      this.emptyBlocks += 1;
      return { rows: [], newColumns: [] };
    }
    const nulls = Math.min(this.pending, this.wanted);
    const filled = read.slice(0, Math.min(last + 1, this.wanted - nulls));
    const newColumns = this.widen(filled);
    const width = this.places.length;
    const rows: (readonly Value[])[] = Array.from({ length: nulls }, () => Array<Value>(width).fill(null));
    filled.forEach((row, at) => rows.push(this.valuesOf(row, top + at)));
    const first = top - this.pending;
    const columns = this.places.map((place) => this.plan.left + place);
    this.notices.shown(first, first + rows.length, columns);
    this.pending = bottom - top - last - 1;
    this.emptyBlocks = 0;
    this.handed += rows.length;
    return { rows, newColumns };
  }

  private valuesOf(row: CellRow, sheetRow: number): readonly Value[] {
    const { show } = this.input.request;
    return this.places.map((place) => {
      const cell = row[place];
      const fault = show === "formulas" ? undefined : faultOf(cell);
      if (fault !== undefined) this.notices.fault(fault, sheetRow, this.plan.left + place);
      return shownOf(cell, show);
    });
  }

  /** Adds the columns behind the last header that these rows are the first to have a value in. */
  private widen(rows: readonly CellRow[]): readonly Column[] {
    if (!this.plan.widens) return [];
    const { show } = this.input.request;
    const known = new Set(this.places);
    const headed = this.plan.shown.length;
    const found = new Set<number>();
    for (const row of rows) {
      for (let place = headed; place < row.length; place += 1) {
        if (!known.has(place) && !found.has(place) && shownOf(row[place], show) !== null) found.add(place);
      }
    }
    const added = [...found].sort((one, other) => one - other);
    const columns = added.map((place) => ({ name: this.plan.names[place] as string }));
    this.places.push(...added);
    this.columns.push(...columns);
    return columns;
  }

  private isEnded(): boolean {
    if (this.first !== undefined) return false;
    return (
      this.wanted <= 0 ||
      this.from >= this.bottom ||
      this.emptyBlocks >= MAX_EMPTY_BLOCKS ||
      this.requests >= MAX_REQUESTS
    );
  }

  /** The last part, with what is told of the end. */
  private ended(rows: Part["rows"], newColumns: Part["newColumns"]): Part {
    const part = { rows, newColumns, done: true };
    if (this.wanted <= 0) return part;
    const { offset, request } = this.input;
    if (this.from >= this.bottom) {
      if (this.plan.view.source.footer) this.notices.say(FOOTER);
      if (offset === 0) this.rowCount = this.handed;
      return part;
    }
    this.bounded = true;
    const unshown = this.from - this.pending;
    if (this.emptyBlocks >= MAX_EMPTY_BLOCKS) {
      const more = request.kind === "sheet" ? '; "cells" can name them' : "";
      this.notices.say(
        `No value stands in rows ${unshown + 1} to ${this.from}. Rows further down were not read${more}.`,
      );
      return part;
    }
    const { left, right } = this.plan.view;
    const rest = rectangleName({ top: unshown, left, bottom: this.bottom, right });
    const goOn =
      request.kind === "sheet" ? `Go on with "cells": "${rest}".` : `The rest stands in ${rest} of its sheet.`;
    this.notices.say(
      `Reading stopped after ${MAX_REQUESTS} requests, at row ${this.from} of ${this.bottom}, to leave some of Google's reads per minute to others. ${goOn}`,
    );
    return part;
  }
}
