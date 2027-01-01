/**
 * Figures over time as one table: a row for each step, and a column for each group and figure, which is the form
 * Studio's chart draws.
 *
 * As many groups are asked for as make 10,000 rows, for the reason of groups.ts, and the ones with the most messages
 * of the whole range are shown.
 */
import { type Column, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import type { Send } from "./client";
import { notGraylog, refusedBeforeSend } from "./errors";
import { mayBeCut } from "./groups";
import type { Read } from "./messages";
import { aboutRange, createNotices, groupsCut, groupsUnread } from "./notices";
import { type Cell, MOST_ROWS, mostRowsWith, nameOfKey, type PivotRow, readPivot, seriesOf } from "./pivot";
import type { RequestOf } from "./request";
import { findFigures } from "./search";
import { storageWord } from "./storage";
import { isoMillis } from "./times";

const MAX_COLUMNS = 1_000;
const DEFAULT_GROUPS = 100;
const MAX_NAME = 300;
const TOO_MANY_VALUES =
  "These steps and figures make more values than one request is asked for: take a longer step, a shorter range or fewer figures. Nothing was sent.";

interface Group {
  readonly key: readonly string[];
  count: number;
  /** The figures of each step, by its millisecond. */
  readonly steps: Map<number, readonly Cell[]>;
}

/** A step states its time in the zone of the account. */
const STEP_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$/;

function millisOf(text: string | undefined): number {
  const ms = text !== undefined && STEP_TIME.test(text) ? Date.parse(text) : Number.NaN;
  if (Number.isNaN(ms)) throw notGraylog();
  return ms;
}

/** The groups of `rows`. Two of one key are two: one of them has as a value what the server writes for none. */
function groupsOf(rows: readonly PivotRow[]): readonly Group[] {
  const groups: Group[] = [];
  const open = new Map<string, Group>();
  for (const { key, step, count, figures } of rows) {
    const name = nameOfKey(key);
    const ms = millisOf(step);
    let group = open.get(name);
    if (group === undefined || group.steps.has(ms)) {
      group = { key, count: 0, steps: new Map() };
      groups.push(group);
      open.set(name, group);
    }
    group.count += count;
    group.steps.set(ms, figures);
  }
  return groups;
}

/** A column's name: the figure, and the values of the group; the figure is left out where it is the only one. */
function nameOf(figure: string, fields: readonly string[], key: readonly string[], alone: boolean): string {
  if (fields.length === 0) return figure;
  const values = `{${fields.map((field, at) => `${field}=${JSON.stringify(key[at])}`).join(", ")}}`;
  const name = alone ? values : `${figure} ${values}`;
  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME).toWellFormed()}...` : name;
}

export async function readSteps(send: Send, request: RequestOf<"steps">): Promise<Read> {
  const { groups: fields, metrics, step, steps, limit = DEFAULT_GROUPS } = request;
  const series = seriesOf(metrics);
  const mostRows = mostRowsWith(series);
  if (steps > mostRows) throw refusedBeforeSend(TOO_MANY_VALUES);
  const mostShown = Math.max(
    1,
    Math.min(Math.floor((MAX_COLUMNS - 1) / metrics.length), Math.floor(mostRows / steps) - 1),
  );
  const most = Math.min(limit, mostShown);
  const asked = Math.max(most + 1, Math.floor(Math.min(MOST_ROWS, mostRows) / steps));
  const [{ result }, storage] = await Promise.all([
    findFigures(send, request, {
      ...(fields.length === 0 ? {} : { groups: { fields, limit: asked } }),
      step,
      series,
    }),
    storageWord(send),
  ]);
  const all = groupsOf(readPivot(result, fields, metrics, true)).toSorted((a, b) => b.count - a.count);
  const shown = all.slice(0, most);
  const notices = createNotices();
  const keys = all.map(({ key }) => key);
  if (mayBeCut(keys, asked)) notices.add(groupsUnread(asked - 1, "a longer step"));
  else if (shown.length < all.length) notices.add(groupsCut(shown.length, all.length, mostShown));
  notices.add(
    ...aboutRange(
      request,
      storage,
      all.every(({ count }) => count === 0),
    ),
  );

  const alone = metrics.length === 1;
  const names = uniqueFieldNames([
    "time",
    ...shown.flatMap(({ key }) => metrics.map(({ text }) => nameOf(text, fields, key, alone))),
  ]);
  const columns: readonly Column[] = names.map((name) => ({ name }));
  const instants = [...new Set(shown.flatMap((group) => [...group.steps.keys()]))].sort((a, b) => a - b);
  const table = instants.map((ms) => [
    isoMillis(ms),
    ...shown.flatMap((group) => group.steps.get(ms) ?? metrics.map(() => undefined)),
  ]);
  return { source: sparseRowsSource(columns, table, table.length), pageApplied: false, ...notices.take() };
}
