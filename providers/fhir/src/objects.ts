/**
 * The tree: the kinds of record the server states that can be searched, each with its filters in the place of columns.
 * It is read from the description the open took, so nothing is sent and nothing of a record is asked for.
 */
import type { DatabaseObject, KindCount, ObjectDetail, ObjectDetailBatch } from "@libredb/provider-sdk/calls";
import type { Description, Kind } from "./description";
import { notSent } from "./errors";
import { shownName } from "./shown";

const MAX_DESCRIBED = 200;

/** The one kind of object, as the manifest names it. */
export const RESOURCE = "resource";

export const countObjects = ({ searchable }: Description): Readonly<Record<string, KindCount>> => ({
  [RESOURCE]: { count: searchable.length },
});

export const listObjects = ({ searchable }: Description): readonly DatabaseObject[] =>
  searchable.map((name) => ({ path: [name], name, kind: RESOURCE }));

/** The kind a path of the tree names. */
export function kindAt(path: readonly string[], { kinds }: Description): readonly [name: string, kind: Kind] {
  const [name = "", ...rest] = path;
  const kind = rest.length === 0 ? kinds.get(name) : undefined;
  if (kind === undefined) throw notSent(`This server states no kind "${shownName(path.join("/"))}".`);
  return [name, kind];
}

/** The filters of a kind. None of them is an element a record has to have, so no column can be selected by its name. */
export function describeObject(path: readonly string[], description: Description): ObjectDetail {
  const [name, { all }] = kindAt(path, description);
  const columns = [...all].map(([filter, type]) => ({
    name: filter,
    type,
    nullable: true,
    isPrimary: false,
    projectable: false,
  }));
  return { path: [name], columns, indexes: [], foreignKeys: [] };
}

export function describeObjects(description: Description, limit = MAX_DESCRIBED): ObjectDetailBatch {
  const { searchable } = description;
  const details = searchable.slice(0, limit).map((name) => describeObject([name], description));
  const reason = `The first ${limit.toLocaleString("en-US")} kinds of record by name are described.`;
  return { details, ...(searchable.length > limit ? { truncated: { limit, reason } } : {}) };
}
