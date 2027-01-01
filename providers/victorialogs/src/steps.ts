/**
 * A table over time: the query's `| stats` worked out for each step of a range, with a row for each step and a column
 * for each series, which is the form Studio's chart draws. It comes in one answer and is shown whole, up to a bound.
 */
import { type Column, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { type Fields, isObject, type JsonObject, listOf, objectsOf, textsIn } from "./answer";
import type { Send } from "./client";
import { notVictoriaLogs, VictoriaLogsError } from "./errors";
import type { Read } from "./lines";
import { createNotices, noLine, noRange, type Notices, partOfStorage, seriesCut, stepsCut } from "./notices";
import { isOpenEnd, rangeOf } from "./ranges";
import type { Range, RequestOf } from "./request";
import { isoMillis, isoNanos } from "./times";

const MAX_COLUMNS = 1_000;
const MAX_CELLS = 250_000;
const MAX_NAME = 300;
const TOO_MANY_POINTS =
  "One series has more than 250,000 points, the most a table holds. Write a longer step or a shorter range.";

interface Table {
  readonly names: readonly string[];
  readonly rows: readonly (readonly (string | number | undefined)[])[];
}

interface Point {
  readonly seconds: number;
  readonly value: string | number;
}

const WHOLE = /^-?[0-9]+$/;

/** A value as the chart draws it: a number, unless it is none or a count with more digits than a number holds. */
function valueOf(text: unknown): string | number {
  if (typeof text !== "string") throw notVictoriaLogs();
  const number = text.trim() === "" ? Number.NaN : Number(text);
  const keepsDigits = !WHOLE.test(text) || Number.isSafeInteger(number);
  return Number.isFinite(number) && keepsDigits ? number : text;
}

function pointOf(pair: unknown): Point {
  const [seconds, value] = listOf(pair);
  if (typeof seconds !== "number") throw notVictoriaLogs();
  return { seconds, value: valueOf(value) };
}

function timeOf(seconds: number): string {
  const time = isoMillis(seconds);
  if (time === undefined) throw notVictoriaLogs();
  return time;
}

const FUNCTION = "__name__";

/** A series as LogsQL writes it: what is worked out, and the fields it is worked out by. */
function nameOf(metric: Fields): string {
  const labels = [...metric].filter(([name]) => name !== FUNCTION).sort(([a], [b]) => (a < b ? -1 : 1));
  const by = labels.map(([label, value]) => `${label}=${JSON.stringify(value)}`).join(", ");
  const name = [metric.get(FUNCTION) ?? "value", ...(by === "" ? [] : [`{${by}}`])].join(" ");
  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME).toWellFormed()}...` : name;
}

function tableOf(series: readonly JsonObject[], notices: Notices): Table {
  const instants = new Set<number>();
  const shown: { readonly name: string; readonly points: ReadonlyMap<number, string | number> }[] = [];
  for (const { metric, values } of series) {
    const points = new Map(
      listOf(values)
        .map(pointOf)
        .map(({ seconds, value }) => [seconds, value]),
    );
    const together = instants.union(points);
    if (together.size > MAX_CELLS) {
      if (shown.length === 0) throw new VictoriaLogsError("byte-budget-refusal", TOO_MANY_POINTS);
      break;
    }
    if (shown.length + 2 > MAX_COLUMNS || together.size * (shown.length + 1) > MAX_CELLS) break;
    for (const seconds of points.keys()) instants.add(seconds);
    shown.push({ name: nameOf(textsIn(metric)), points });
  }
  if (shown.length < series.length) notices.add(seriesCut(shown.length, series.length));
  return {
    names: uniqueFieldNames(["time", ...shown.map(({ name }) => name)]),
    rows: [...instants]
      .sort((a, b) => a - b)
      .map((seconds) => [timeOf(seconds), ...shown.map(({ points }) => points.get(seconds))]),
  };
}

/** The parameters of a range. The server widens it to whole steps, so a filter keeps what stands outside of it out. */
function boundsOf(range: Range, shiftsTime: boolean): Readonly<Record<string, string>> {
  const start = isoNanos(range.start);
  const end = isoNanos(isOpenEnd(range) ? range.end - BigInt(1) : range.end);
  // An option that moves the times of the lines does not move those of the filter.
  return { start, end, ...(shiftsTime ? {} : { extra_filters: `_time:[${start}, ${end})` }) };
}

export async function readSteps(send: Send, request: RequestOf<"steps">): Promise<Read> {
  const { query, limit = Number.POSITIVE_INFINITY, stepMs, shiftsTime, allowsPartial } = request;
  const { window, told = window, assumed } = await rangeOf(send, request);
  const params = { query, step: `${stepMs}ms`, ...boundsOf(told, shiftsTime) };
  const { data, partial } = await send({ route: "steps", params });
  const { status, data: table } = isObject(data) ? data : {};
  if (status !== "success" || !isObject(table) || table.resultType !== "matrix") throw notVictoriaLogs();

  const notices = createNotices();
  if (assumed) notices.add(noRange(told));
  const { names, rows } = tableOf(objectsOf(table.result), notices);
  if (!assumed && rows.length === 0) notices.add(noLine(told, request.rangeStated && request.namesTime, "row"));
  if (rows.length > limit) notices.add(stepsCut(limit, rows.length));
  notices.add(...partOfStorage(partial, allowsPartial, "rows"));
  const shown = rows.slice(0, limit);
  const columns: readonly Column[] = names.map((name) => ({ name }));
  return { source: sparseRowsSource(columns, shown, shown.length), pageApplied: false, ...notices.take() };
}
