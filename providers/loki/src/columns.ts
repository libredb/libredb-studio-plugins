/**
 * The columns of lines that share no labels: the time and the line, then the labels in the order they are seen, and
 * those a later part brings after them. No column states a type, since a label is a text and only its reader knows more.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { LineRow } from "./cursor";
import { LokiError } from "./errors";
import { isoNanos } from "./times";

const FIXED: readonly Column[] = [{ name: "time" }, { name: "line" }];
const MAX_COLUMNS = 1_000;
const TOO_MANY =
  "These lines have more than 1,000 different labels. Keep the ones to read, for example with | keep level, msg.";

export interface Columns {
  /** The columns every result has. */
  readonly fixed: readonly Column[];
  /** Takes the labels of `rows`, and answers the columns they bring. */
  add(rows: readonly LineRow[]): readonly Column[];
  /** The cells of `row` under the columns so far, undefined for a label it does not have. */
  cells(row: LineRow): readonly (string | undefined)[];
}

/** The three groups of a line's labels, in the order they are shown in. */
const groupsOf = ({ stream, metadata, parsed }: LineRow) => [stream, metadata, parsed];

export function createColumns(): Columns {
  /** The place of each label's cell. */
  const places = new Map<string, number>();
  const names = new Set(FIXED.map(({ name }) => name));
  const named = (wanted: string): Column => {
    let name = wanted;
    for (let repeat = 2; names.has(name); repeat += 1) name = `${wanted} (${repeat})`;
    names.add(name);
    return { name };
  };
  return {
    fixed: FIXED,
    add(rows) {
      const brought: Column[] = [];
      for (const row of rows) {
        for (const group of groupsOf(row)) {
          for (const [label] of group) {
            if (places.has(label)) continue;
            if (names.size === MAX_COLUMNS) throw new LokiError("byte-budget-refusal", TOO_MANY);
            places.set(label, names.size);
            brought.push(named(label));
          }
        }
      }
      return brought;
    },
    cells(row) {
      const cells: (string | undefined)[] = Array(names.size).fill(undefined);
      cells[0] = isoNanos(row.ns);
      cells[1] = row.line;
      for (const group of groupsOf(row)) {
        for (const [label, value] of group) cells[places.get(label) as number] ??= value;
      }
      return cells;
    },
  };
}
