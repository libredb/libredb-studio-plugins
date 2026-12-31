/**
 * The tree: the sheets, tables and named ranges of the spreadsheet, at the root. The size of a grid is not told as a
 * count of rows, since most of its rows are empty, and the columns are said to be sampled.
 */
import type { DatabaseObject, KindCount, ObjectDetail, ObjectDetailBatch } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { refusedBeforeSend, SheetsError } from "./errors";
import { GONE } from "./grid";
import { type Head, readHeadsOf } from "./heads";
import { findSource, type Source } from "./metadata";
import { objectPath, readObjectPath } from "./object-path";
import type { RefreshingValue } from "./refresh";
import { SOURCE_KINDS, type SourceKind } from "./request";
import type { Held } from "./spreadsheets";

export interface TreeScope {
  readonly spreadsheets: RefreshingValue<Held>;
  readonly send: Send;
  readonly signal: AbortSignal;
}

const NO_LEVELS = "A spreadsheet has no level above its sheets.";
const NO_KIND = "A spreadsheet has sheets, tables and named ranges.";
const NO_OBJECT = "The spreadsheet has no object of this name any more. Refresh the tree.";
const figure = (count: number): string => count.toLocaleString("en-US");

function requireRoot(container: readonly string[]): void {
  if (container.length > 0) throw refusedBeforeSend(NO_LEVELS);
}

function kindOf(kind: string): SourceKind {
  const known = SOURCE_KINDS.find((each) => each === kind);
  if (known === undefined) throw refusedBeforeSend(NO_KIND);
  return known;
}

const ofKind = ({ spreadsheet }: Held, kind: SourceKind): readonly Source[] =>
  spreadsheet.sources.filter((source) => source.kind === kind);

export async function countObjects(
  { spreadsheets, signal }: TreeScope,
  container: readonly string[],
): Promise<Readonly<Record<SourceKind, KindCount>>> {
  requireRoot(container);
  const held = await spreadsheets.get(signal);
  const countOf = (kind: SourceKind): KindCount => {
    const [listed, found] = [ofKind(held, kind).length, held.spreadsheet.found[kind]];
    if (listed === found) return { count: listed };
    return { count: listed, sampledFrom: `the first ${figure(listed)} of ${figure(found)}` };
  };
  return { sheet: countOf("sheet"), table: countOf("table"), range: countOf("range") };
}

export async function listObjects(
  { spreadsheets, signal }: TreeScope,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  requireRoot(container);
  const known = kindOf(kind);
  return ofKind(await spreadsheets.get(signal), known).map(({ name, hidden }) => ({
    path: objectPath(known, name),
    name,
    kind,
    ...(hidden ? { status: known === "sheet" ? "hidden" : "on a hidden sheet" } : {}),
  }));
}

const detailOf = ({ kind, name }: Source, { columns }: Head): ObjectDetail => ({
  path: objectPath(kind, name),
  columns,
  indexes: [],
  foreignKeys: [],
});

/** Does `work` with what is held, and once more with a fresh answer where Google knew no such sheet any more. */
async function located<T>({ spreadsheets, signal }: TreeScope, work: (held: Held) => Promise<T>): Promise<T> {
  const held = await spreadsheets.get(signal);
  try {
    return await work(held);
  } catch (error) {
    if (!(error instanceof SheetsError && error.facts.stale === true)) throw error;
    spreadsheets.forget(held);
  }
  try {
    return await work(await spreadsheets.get(signal));
  } catch (error) {
    if (!(error instanceof SheetsError && error.facts.stale === true)) throw error;
    throw new SheetsError("query", GONE);
  }
}

export function describeOne(scope: TreeScope, path: readonly string[]): Promise<ObjectDetail> {
  const { kind, name } = readObjectPath(path);
  return located(scope, async ({ spreadsheet, heads }) => {
    const source = findSource(spreadsheet, kind, name);
    if (source === undefined) throw new SheetsError("query", NO_OBJECT);
    const head = heads.held()?.get(source) ?? (await readHeadsOf([source], scope.send)).get(source);
    return detailOf(source, head as Head);
  });
}

export function describeAll(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
  limit = Number.POSITIVE_INFINITY,
): Promise<ObjectDetailBatch> {
  requireRoot(container);
  const known = kindOf(kind);
  return located(scope, async (held) => {
    const sources = ofKind(held, known);
    if (sources.length === 0) return { details: [] };
    // The heads of all three kinds are read together, so the calls for the other two cost nothing.
    const heads = await held.heads.get(scope.signal);
    const details = sources
      .flatMap((source) => {
        const head = heads.get(source);
        return head === undefined ? [] : [detailOf(source, head)];
      })
      .slice(0, limit);
    if (details.length === sources.length) return { details };
    const [described, all] = [figure(details.length), figure(sources.length)];
    const reason = `Columns were read for ${described} of ${all} objects, to spare Google's reads per minute. Opening an object reads its own.`;
    return { details, truncated: { limit: details.length, reason } };
  });
}
