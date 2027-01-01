/**
 * Figures over groups as one table, the groups with the most messages first.
 *
 * The storage counts groups in each of its parts and joins the longest list of each, so the counts of a list that was
 * cut there are estimates. So the cut is made here: every group is asked for, whatever `limit` says, and where fewer
 * came than were asked for, each part gave all it has and every figure is exact.
 */
import { type Column, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import type { Send } from "./client";
import type { Read } from "./messages";
import { aboutRange, createNotices, groupsCut, groupsUnread } from "./notices";
import { cellsOfKeys, isWithoutValue, type PivotRow, readPivot, seriesOf } from "./pivot";
import type { RequestOf } from "./request";
import { findFigures } from "./search";
import { storageWord } from "./storage";

const MAX_GROUPS = 10_000;
const MAX_CELLS = 250_000;

/** Whether as many groups came as were `asked` for, beside the one without any of the fields. */
export function mayBeCut(keys: readonly (readonly string[])[], asked: number): boolean {
  return keys.length - (keys.some(isWithoutValue) ? 1 : 0) >= asked;
}

const byMessages = (a: PivotRow, b: PivotRow): number => b.count - a.count;

export async function readGroups(send: Send, request: RequestOf<"groups">): Promise<Read> {
  const { groups: fields, metrics, limit = MAX_GROUPS } = request;
  const width = fields.length + metrics.length;
  const mostShown = Math.min(MAX_GROUPS, Math.floor(MAX_CELLS / width));
  const asked = MAX_GROUPS + 1;
  const [{ result }, storage] = await Promise.all([
    findFigures(send, request, {
      ...(fields.length === 0 ? {} : { groups: { fields, limit: asked } }),
      series: seriesOf(metrics),
    }),
    storageWord(send),
  ]);
  const rows = readPivot(result, fields, metrics, false).toSorted(byMessages);
  const shown = rows.slice(0, Math.min(limit, mostShown));
  const notices = createNotices();
  const keys = rows.map(({ key }) => key);
  if (mayBeCut(keys, asked)) notices.add(groupsUnread(asked - 1, false));
  else if (shown.length < rows.length) notices.add(groupsCut(shown.length, rows.length, mostShown));
  notices.add(
    ...aboutRange(
      request,
      storage,
      rows.every(({ count }) => count === 0),
    ),
  );

  // Told apart among all the groups, so that one that is cut away leaves no doubt behind.
  const cells = cellsOfKeys(keys);
  const names = uniqueFieldNames([...fields, ...metrics.map(({ text }) => text)]);
  const columns: readonly Column[] = names.map((name) => ({ name }));
  const table = shown.map(({ figures }, at) => [...(cells[at] ?? []), ...figures]);
  return { source: sparseRowsSource(columns, table, table.length), pageApplied: false, ...notices.take() };
}
