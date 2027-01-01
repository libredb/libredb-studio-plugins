/** The order of a table's snapshots, the branches and tags on them, and which of them the current one comes from. */
import type { Figure, LogEntry, Ref, Snapshot, TableMetadata } from "./answers";
import { compareNames } from "./names";
import { digitsOf } from "./values";

/** Two whole numbers by their size, of which a double may hold neither. */
function compareFigures(left: Figure | undefined, right: Figure | undefined): number {
  if (typeof left === "number" && typeof right === "number") return left - right;
  const [one, other] = [left, right].map((figure) => (figure === undefined ? "" : digitsOf(figure)));
  if (one === other) return 0;
  // One that is no whole number has no place among the others, so it stands at the end.
  const [first, second] = [one, other].map((digits) =>
    /^-?\d+$/.test(digits ?? "") ? BigInt(digits as string) : undefined,
  );
  if (first === undefined || second === undefined) return first === second ? 0 : first === undefined ? -1 : 1;
  return first < second ? -1 : 1;
}

/** The newest first: by their time, then by their number in the table, then by their id. */
export const newestFirst = (snapshots: readonly Snapshot[]): readonly Snapshot[] =>
  snapshots.toSorted(
    (a, b) =>
      compareFigures(b["timestamp-ms"], a["timestamp-ms"]) ||
      compareFigures(b["sequence-number"], a["sequence-number"]) ||
      compareFigures(b["snapshot-id"], a["snapshot-id"]),
  );

/** The newest first. Two entries of one time stay as the catalog wrote them, the later one in front. */
export const newestEntryFirst = (log: readonly LogEntry[]): readonly LogEntry[] =>
  log.toReversed().sort((a, b) => compareFigures(b["timestamp-ms"], a["timestamp-ms"]));

/** A table that states no branches at all has `main` on its current snapshot, as the format says. */
const mainAlone = (id: Figure | undefined): Readonly<Record<string, Ref>> =>
  id === undefined || id === -1 ? {} : { main: { "snapshot-id": id, type: "branch" } };

export const refsOf = ({
  refs,
  "current-snapshot-id": current,
}: TableMetadata): readonly (readonly [name: string, ref: Ref])[] =>
  Object.entries(refs ?? mainAlone(current)).sort(([left], [right]) => compareNames(left, right));

/** The names of the branches and tags on each snapshot, by its digits. */
export function refNamesOf(metadata: TableMetadata): ReadonlyMap<string, readonly string[]> {
  const names = new Map<string, string[]>();
  for (const [name, { "snapshot-id": id }] of refsOf(metadata)) {
    const own = names.get(digitsOf(id));
    if (own === undefined) names.set(digitsOf(id), [name]);
    else own.push(name);
  }
  return names;
}

/** The digits of the current snapshot, or undefined for none, which a catalog may write as -1. */
export function currentIdOf({ "current-snapshot-id": id }: TableMetadata): string | undefined {
  return id === undefined || id === -1 ? undefined : digitsOf(id);
}

/** Each snapshot by its digits. */
export const byId = (snapshots: readonly Snapshot[]): ReadonlyMap<string, Snapshot> =>
  new Map(snapshots.map((each) => [digitsOf(each["snapshot-id"]), each]));

/**
 * Whether the current snapshot comes from the one of these digits: undefined where its parents are not kept as far back
 * as would say so.
 */
export function ancestry(metadata: TableMetadata): (id: string) => boolean | undefined {
  const snapshots = byId(metadata.snapshots ?? []);
  const ancestors = new Set<string>();
  let isWhole = true;
  for (let id = currentIdOf(metadata); id !== undefined && !ancestors.has(id);) {
    ancestors.add(id);
    const snapshot = snapshots.get(id);
    if (snapshot === undefined) isWhole = false;
    const parent: Figure | undefined = snapshot?.["parent-snapshot-id"];
    id = parent === undefined || parent === -1 ? undefined : digitsOf(parent);
  }
  return (id) => ancestors.has(id) || (isWhole ? false : undefined);
}

/** Whether snapshots older than the oldest of `snapshots`, which stand newest first, were once in the table. */
export function lacksOlder(snapshots: readonly Snapshot[]): boolean {
  const oldest = snapshots.at(-1);
  if (oldest === undefined) return false;
  const { "parent-snapshot-id": parent, "sequence-number": number } = oldest;
  const hasParent = parent !== undefined && parent !== -1;
  return hasParent
    ? !snapshots.some(({ "snapshot-id": id }) => digitsOf(id) === digitsOf(parent))
    : compareFigures(number ?? 0, 1) > 0;
}
