/**
 * A query whose answer is rows and no longer lines, such as one with `| stats`: they have no time to go on by, so they
 * come in one answer and are shown whole, up to a bound. The server cuts an answer and does not say so, so one row more
 * is asked for. Which rows a cut keeps is the server's choice, unless the query sorts them.
 */
import { type Column, sparseRowsSource } from "@libredb/provider-sdk/calls";
import type { Fields } from "./answer";
import type { Send } from "./client";
import { VictoriaLogsError } from "./errors";
import type { Read } from "./lines";
import { createNotices, noLine, noRange, partOfStorage, rowsCut, rowsCutByLimit } from "./notices";
import { rangeOf, timesOf } from "./ranges";
import type { RequestOf } from "./request";

const MAX_ROWS = 10_000;
const MAX_COLUMNS = 1_000;
const MAX_CELLS = 250_000;
const TOO_MANY = "A row has more than 1,000 fields. Keep the ones to read, for example with | fields level, app.";

type Cell = string | number | undefined;

const NOT_FINITE = new Set(["NaN", "+Inf", "-Inf"]);
/** Whether a number keeps every sign of `text`: one with a zero more, or with too many digits, does not. */
const isNumber = (text: string): boolean => String(Number(text)) === text && Number.isFinite(Number(text));

/** The first of `rows` that fit a table, and the names of their fields as they come. */
function fitting(rows: readonly Fields[]): { readonly shown: readonly Fields[]; readonly names: readonly string[] } {
  const names = new Set<string>();
  let count = 0;
  for (const fields of rows) {
    const together = names.union(fields);
    if (together.size > MAX_COLUMNS || together.size * (count + 1) > MAX_CELLS) break;
    for (const name of fields.keys()) names.add(name);
    count += 1;
  }
  if (count === 0 && rows.length > 0) throw new VictoriaLogsError("byte-budget-refusal", TOO_MANY);
  return { shown: rows.slice(0, count), names: [...names] };
}

/** The cells of a field: numbers where each of its texts is one, and otherwise its texts as they came. */
function cellsOf(rows: readonly Fields[], name: string): readonly Cell[] {
  const texts = rows.map((fields) => fields.get(name));
  const present = texts.filter((text) => text !== undefined);
  const areNumbers = present.some(isNumber) && present.every((text) => isNumber(text) || NOT_FINITE.has(text));
  return areNumbers ? texts.map((text) => (text !== undefined && isNumber(text) ? Number(text) : text)) : texts;
}

export async function readRows(send: Send, request: RequestOf<"rows">): Promise<Read> {
  const { query, rowsBy, limit: written = Number.POSITIVE_INFINITY, allowsPartial } = request;
  const { window, told, assumed, now } = await rangeOf(send, request);
  const limit = Math.min(written, MAX_ROWS);
  // The server counts a row without a field and leaves it out, so those are taken out before they are counted.
  const text = `${query}\n| drop_empty_fields | limit ${limit + 1}`;
  const params = { query: text, ...timesOf(window, now) };
  const { lines, partial } = await send({ route: "query", params, answers: "rows" });
  const { shown, names } = fitting(lines.slice(0, limit));

  const notices = createNotices();
  if (told !== undefined) {
    if (assumed) notices.add(noRange(told));
    else if (lines.length === 0) notices.add(noLine(told, request.rangeStated && request.namesTime, "row"));
  }
  if (shown.length < lines.length) {
    notices.add(shown.length === written ? rowsCutByLimit(written) : rowsCut(shown.length, rowsBy));
  }
  notices.add(...partOfStorage(partial, allowsPartial, "rows"));
  const columns: readonly Column[] = names.map((name) => ({ name }));
  const cells = names.map((name) => cellsOf(shown, name));
  const rows = shown.map((_, row) => cells.map((column) => column[row]));
  return { source: sparseRowsSource(columns, rows, rows.length), pageApplied: false, ...notices.take() };
}
