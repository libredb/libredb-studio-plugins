/**
 * The tree: the three levels an archive is searched at, each with its filters in the place of columns. Every archive has
 * the same, so nothing is sent for it, and no study is asked for.
 */
import type { DatabaseObject, KindCount, ObjectDetail, ObjectDetailBatch } from "@libredb/provider-sdk/calls";
import { notSent } from "./errors";
import { type Filter, FILTERS, type Form } from "./filters";
import { shownName } from "./shown";

/** The one kind of object, as the manifest names it. */
export const LEVEL = "level";

const LEVELS = ["studies", "series", "instances"] as const;
type Level = (typeof LEVELS)[number];

/** What a filter takes, as the tree writes it. */
const TYPES: Readonly<Record<Form, string>> = {
  date: "date",
  time: "time",
  uids: "UID",
  whole: "number",
  code: "code",
  codes: "code",
  text: "text",
  name: "name",
};

export const countObjects = (): Readonly<Record<string, KindCount>> => ({ [LEVEL]: { count: LEVELS.length } });

export const listObjects = (): readonly DatabaseObject[] => LEVELS.map((name) => ({ path: [name], name, kind: LEVEL }));

/** None of the filters is an element a row has to have, so no column can be selected by its name. */
const columnOf = ({ word, form }: Filter) => ({
  name: word,
  type: TYPES[form],
  nullable: true,
  isPrimary: false,
  projectable: false,
});

const detailOf = (level: Level): ObjectDetail => ({
  path: [level],
  columns: FILTERS[level].map(columnOf),
  indexes: [],
  foreignKeys: [],
});

export function describeObject(path: readonly string[]): ObjectDetail {
  const level = LEVELS.find((each) => path.length === 1 && path[0] === each);
  if (level === undefined) throw notSent(`An archive has no level "${shownName(path.join("/"))}".`);
  return detailOf(level);
}

export function describeObjects(limit: number = LEVELS.length): ObjectDetailBatch {
  const reason = `The first ${limit.toLocaleString("en-US")} levels are described.`;
  return {
    details: LEVELS.slice(0, limit).map(detailOf),
    ...(LEVELS.length > limit ? { truncated: { limit, reason } } : {}),
  };
}
