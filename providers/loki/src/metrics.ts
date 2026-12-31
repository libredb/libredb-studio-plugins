/**
 * The answer of a metric query as a table: a row for each series at one instant, or a row for each instant of a range
 * with a column for each series, which is the form Studio's chart draws. It comes in one answer and is shown whole; the
 * server bounds the series, and what a table holds is bounded here.
 */
import { type Column, type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { isObject, type JsonObject, listOf, objectsOf } from "./answer";
import type { Send } from "./client";
import { LokiError, notLoki } from "./errors";
import type { Read } from "./lines";
import { createNotices, type Notices, rowsCut, seriesCut } from "./notices";
import type { RequestOf } from "./request";
import { isoMillis, secondsOf } from "./times";

const MAX_COLUMNS = 1_000;
const MAX_CELLS = 250_000;
const MAX_NAME = 300;
const TOO_MANY_LABELS =
  "These series have more than 1,000 different labels. Group them by the ones to read, for example with sum by (app).";
const TOO_MANY_POINTS =
  "One series has more than 250,000 points, the most a table holds. Write a longer step or a shorter range.";

type Labels = readonly (readonly [name: string, value: string])[];
type Cell = string | number | undefined;

interface Table {
  readonly names: readonly string[];
  readonly rows: readonly (readonly Cell[])[];
}

interface Point {
  readonly seconds: number;
  readonly value: string | number;
}

const NOT_FINITE = new Set(["NaN", "+Inf", "-Inf"]);

function valueOf(text: unknown): string | number {
  if (typeof text !== "string" || text === "") throw notLoki();
  const number = Number(text);
  if (Number.isFinite(number)) return number;
  if (!NOT_FINITE.has(text)) throw notLoki();
  return text;
}

function pointOf(pair: unknown): Point {
  const [seconds, value] = listOf(pair);
  if (typeof seconds !== "number") throw notLoki();
  return { seconds, value: valueOf(value) };
}

function timeOf(seconds: number): string {
  const time = isoMillis(seconds);
  if (time === undefined) throw notLoki();
  return time;
}

/** The labels of a series by name. */
function labelsOf({ metric }: JsonObject): Labels {
  if (!isObject(metric)) throw notLoki();
  const labels = Object.entries(metric);
  if (!labels.every((label): label is [string, string] => typeof label[1] === "string")) throw notLoki();
  return labels.sort(([a], [b]) => (a < b ? -1 : 1));
}

function vectorTable(result: unknown, notices: Notices): Table {
  const series = objectsOf(result).map((each) => ({ labels: labelsOf(each), point: pointOf(each.value) }));
  const labels = [...new Set(series.flatMap(({ labels: own }) => own.map(([name]) => name)))].sort();
  if (labels.length + 2 > MAX_COLUMNS) throw new LokiError("byte-budget-refusal", TOO_MANY_LABELS);
  const shown = series.slice(0, Math.floor(MAX_CELLS / (labels.length + 2)));
  if (shown.length < series.length) notices.add(seriesCut(shown.length, series.length));
  // The two columns of the table's own keep their names, and a label called the same gets another.
  const [time = "", value = "", ...names] = uniqueFieldNames(["time", "value", ...labels]);
  return {
    names: [time, ...names, value],
    rows: shown.map(({ labels: own, point }) => {
      const cells = new Map(own);
      return [timeOf(point.seconds), ...labels.map((name) => cells.get(name)), point.value];
    }),
  };
}

/** A series as LogQL writes its labels. */
function nameOf(labels: Labels): string {
  if (labels.length === 0) return "value";
  const name = `{${labels.map(([label, value]) => `${label}=${JSON.stringify(value)}`).join(", ")}}`;
  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME).toWellFormed()}...` : name;
}

function matrixTable(result: unknown, notices: Notices): Table {
  const series = objectsOf(result);
  const instants = new Set<number>();
  const shown: { readonly name: string; readonly points: ReadonlyMap<number, string | number> }[] = [];
  for (const each of series) {
    const points = new Map(
      listOf(each.values)
        .map(pointOf)
        .map(({ seconds, value }) => [seconds, value]),
    );
    const together = instants.union(points);
    if (together.size > MAX_CELLS) {
      if (shown.length === 0) throw new LokiError("byte-budget-refusal", TOO_MANY_POINTS);
      break;
    }
    if (shown.length + 2 > MAX_COLUMNS || together.size * (shown.length + 1) > MAX_CELLS) break;
    for (const seconds of points.keys()) instants.add(seconds);
    shown.push({ name: nameOf(labelsOf(each)), points });
  }
  if (shown.length < series.length) notices.add(seriesCut(shown.length, series.length));
  return {
    names: uniqueFieldNames(["time", ...shown.map(({ name }) => name)]),
    rows: [...instants]
      .sort((a, b) => a - b)
      .map((seconds) => [timeOf(seconds), ...shown.map(({ points }) => points.get(seconds))]),
  };
}

const scalarTable = (result: unknown): Table => ({ names: ["value"], rows: [[pointOf(result).value]] });

/** The forms an answer can have, by the form of what was asked for. */
const TABLES = {
  instant: new Map([
    ["vector", vectorTable],
    ["scalar", scalarTable],
  ]),
  range: new Map([["matrix", matrixTable]]),
} as const;

export async function readMetric(send: Send, request: RequestOf<"instant"> | RequestOf<"range">): Promise<Read> {
  const { query, limit = Number.POSITIVE_INFINITY } = request;
  const { data, warnings } = await send(
    request.form === "instant"
      ? { route: "query", params: { query, time: String(request.time) } }
      : {
          route: "queryRange",
          params: {
            query,
            start: String(request.start),
            end: String(request.end),
            step: secondsOf(request.stepMs),
          },
        },
  );
  const notices = createNotices();
  const table = isObject(data) ? TABLES[request.form].get(String(data.resultType)) : undefined;
  if (table === undefined) throw notLoki();
  const { names, rows } = table((data as JsonObject).result, notices);
  if (rows.length > limit) notices.add(rowsCut(limit, rows.length));
  notices.add(...warnings);
  const shown = rows.slice(0, limit);
  const columns: readonly Column[] = names.map((name) => ({ name }));
  const source: ResultSource = sparseRowsSource(columns, shown, shown.length);
  return { source, pageApplied: false, ...notices.take() };
}
