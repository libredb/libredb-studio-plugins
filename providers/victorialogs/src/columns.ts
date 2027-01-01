/**
 * The columns of lines that share no fields: the time and the line, then the other fields by name, and those a later
 * line brings after them. No column states a type, since a field is a text and only its reader knows more.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { LineRow } from "./cursor";
import { VictoriaLogsError } from "./errors";
import { isoNanos } from "./times";

/** The fields every line may have, by the name its column has. */
const OWN_NAMES: ReadonlyMap<string, string> = new Map([
  ["_time", "time"],
  ["_msg", "line"],
]);
/** The server's own names of a line's stream, which stand behind the fields that were sent. */
const LAST: readonly string[] = ["_stream", "_stream_id"];
const MAX_COLUMNS = 1_000;
const TOO_MANY =
  "These lines have more than 1,000 different fields. Keep the ones to read, for example with | fields _time, _msg, level.";

/** The order of two texts by code point, which the default sort's code units are not. */
export function byCodePoint(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/** The names of fields in the order of their columns, without the time and the line. */
export function inOrder(names: Iterable<string>): readonly string[] {
  const all = new Set(names);
  const others = [...all].filter((name) => !OWN_NAMES.has(name) && !LAST.includes(name));
  return [...others.sort(byCodePoint), ...LAST.filter((name) => all.has(name))];
}

/** Names columns one after the other, so that none is called as one before it or as the two of every line. */
export function columnNamer(): (field: string) => string {
  const taken = new Set(OWN_NAMES.values());
  return (field) => {
    const own = OWN_NAMES.get(field);
    if (own !== undefined) return own;
    let name = field;
    for (let repeat = 2; taken.has(name); repeat += 1) name = `${field} (${repeat})`;
    taken.add(name);
    return name;
  };
}

export interface Columns {
  /** Takes the fields of `rows`, and answers the columns they bring, the first time with those every result has. */
  add(rows: readonly LineRow[]): readonly Column[];
  /** The cells of `row` under the columns so far, undefined for a field it does not have. */
  cells(row: LineRow): readonly (string | undefined)[];
}

export function createColumns(): Columns {
  /** The place of each field's cell. */
  const places = new Map<string, number>();
  const nameOf = columnNamer();
  return {
    add(rows) {
      const brought = new Set<string>();
      for (const { fields } of rows) {
        for (const field of fields.keys()) if (!places.has(field)) brought.add(field);
      }
      if (places.size === 0) {
        brought.add("_time");
        // Lines may have no text of their own; where there is no line at all, none says so.
        if (rows.length === 0) brought.add("_msg");
      }
      const own = [...OWN_NAMES.keys()].filter((field) => brought.has(field));
      return [...own, ...inOrder(brought)].map((field) => {
        if (places.size === MAX_COLUMNS) throw new VictoriaLogsError("byte-budget-refusal", TOO_MANY);
        places.set(field, places.size);
        return { name: nameOf(field) };
      });
    },
    cells({ ns, fields }) {
      const cells: (string | undefined)[] = Array(places.size).fill(undefined);
      for (const [field, value] of fields) cells[places.get(field) as number] = value;
      cells[places.get("_time") as number] = isoNanos(ns);
      return cells;
    },
  };
}
