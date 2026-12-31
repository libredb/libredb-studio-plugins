/**
 * What the server says about a search behind it: `SHOW META`, sent in the same request, so it is about this search. It is
 * taken out of the results and leaves the warnings a user has to read.
 */
import type { ResultSet } from "./answer";
import type { Paged } from "./limit";

/** The results of the user's own, and the values of `SHOW META`, or undefined where the server left them out. */
export interface Told {
  readonly sets: readonly ResultSet[];
  readonly meta: ReadonlyMap<string, string> | undefined;
}

/** The server's second process answers some searches itself and passes over what stands behind them. */
export function takeMeta(sets: readonly ResultSet[], asksMeta: boolean): Told {
  const last = sets.at(-1);
  const names = last?.columns?.map(({ name }) => name).join();
  if (!asksMeta || last === undefined || sets.length < 2 || names !== "Variable_name,Value") {
    return { sets, meta: undefined };
  }
  const values = last.rows.flatMap(([name, value]) =>
    typeof name === "string" && typeof value === "string" ? [[name, value] as const] : [],
  );
  return { sets: sets.slice(0, -1), meta: new Map(values) };
}

const count = (rows: number): string => rows.toLocaleString("en-US");

/** The sentence for a search that found more rows than the server kept, or undefined. */
export function cutShort({ meta, sets }: Told, { window }: Pick<Paged, "window">): string | undefined {
  const found = meta?.get("total_found") ?? "";
  if (window === undefined || !/^\d{1,15}$/.test(found)) return undefined;
  const shown = sets[0]?.rows.length ?? 0;
  if (shown >= window.limit || Number(found) <= window.offset + shown) return undefined;
  const least = meta?.get("total_relation") === "gte" ? "at least " : "";
  return `The search found ${least}${count(Number(found))} rows, and only ${count(shown)} of the ${count(window.limit)} asked for came: the server keeps no more than max_matches. Raise it with OPTION max_matches.`;
}

/**
 * The sentence for a search that made more groups than the server keeps, or undefined. A group that is dropped on the way
 * and found again counts from there, so its figures are too small, and nothing in the rows says so.
 */
export function groupsDropped({ meta }: Told, kept: number | undefined): string | undefined {
  const found = meta?.get("total_found") ?? "";
  if (kept === undefined || !/^\d{1,15}$/.test(found) || Number(found) <= kept) return undefined;
  return `This search makes more groups than the ${count(kept)} the server keeps at a time, so some may be missing here, and what is counted or summed in the others may be too small. Give a larger number with OPTION max_matches.`;
}
