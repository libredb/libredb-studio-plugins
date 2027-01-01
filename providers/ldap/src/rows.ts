/**
 * The columns of entries that share no attributes: the name first, then the attributes a command names, then those an
 * entry brings, each found by its name without case. What is not shown of an entry is said by attribute.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { BOUNDS } from "./bounds";
import { closedName } from "./closed";
import type { Entry } from "./messages";
import { listed, shownSentence } from "./shown";
import { cellOf, isTime, timeOf } from "./values";

export type Row = readonly (string | readonly string[] | undefined)[];

export interface Columns {
  /** The columns every row has. */
  readonly fixed: readonly Column[];
  /** Takes the attributes of `entries`, and answers the columns they bring. */
  add(entries: readonly Entry[]): readonly Column[];
  /** The cells of `entry` under the columns so far, undefined for an attribute it does not have. */
  cells(entry: Entry): Row;
  /** What is to be said of the entries whose cells were made. */
  notices(): readonly string[];
}

const NAME = "dn";
/** A part of the values of an attribute, as a domain controller gives a long one. */
const RANGE = /;range=([0-9]+)-([0-9]+|\*)$/i;
/** The words of an attribute list that name no attribute. */
const NO_NAME = /^(?:[*+@]|1\.1$)/;

const withoutRange = (name: string): string => name.replace(RANGE, "");
const baseName = (name: string): string => name.split(";", 1)[0] as string;

interface Place {
  readonly value: number;
  /** The column of the same attribute's instant. */
  readonly time: number | undefined;
}

/** The columns of a search that names `asked`. */
export function createColumns(asked: readonly string[]): Columns {
  /** The place of each attribute's cells, by its name in lower case, undefined for one that has no room. */
  const places = new Map<string, Place | undefined>();
  const names = new Set([NAME]);
  const leftOut = new Set<string>();
  const withheld = new Set<string>();
  /** Whether an attribute was let go that is closed by how it ends. */
  let withheldOthers = false;
  const cut = new Set<string>();
  /** The next range of each attribute that came in parts. */
  const ranges = new Map<string, number>();

  /** `wanted`, or with a number behind it where a column has that name. */
  function named(wanted: string): Column {
    let name = wanted;
    for (let repeat = 2; names.has(name); repeat += 1) name = `${wanted} (${repeat})`;
    names.add(name);
    return { name };
  }

  function place(wanted: string): readonly Column[] {
    const key = withoutRange(wanted).toLowerCase();
    if (places.has(key)) return [];
    const hasTime = isTime(key);
    if (names.size + (hasTime ? 2 : 1) > BOUNDS.columns) {
      places.set(key, undefined);
      leftOut.add(wanted);
      return [];
    }
    const value = names.size;
    const column = named(shownSentence(wanted));
    places.set(key, { value, time: hasTime ? value + 1 : undefined });
    return hasTime ? [column, named(`${column.name} (time)`)] : [column];
  }

  const fixed = [{ name: NAME }, ...asked.filter((name) => !NO_NAME.test(name)).flatMap(place)];

  return {
    fixed,
    add(entries) {
      const brought: Column[] = [];
      for (const { attributes } of entries) {
        for (const { name, values } of attributes) if (values.length > 0) brought.push(...place(withoutRange(name)));
      }
      return brought;
    },
    cells({ dn, attributes, withheld: closed }) {
      const row: (string | readonly string[] | undefined)[] = Array(names.size).fill(undefined);
      row[0] = dn;
      for (const { name, values } of attributes) {
        const range = RANGE.exec(name);
        const whole = withoutRange(name);
        const at = places.get(whole.toLowerCase());
        if (at === undefined || values.length === 0) continue;
        const { value, isCut } = cellOf(baseName(name), values);
        row[at.value] = value;
        if (isCut) cut.add(whole);
        if (range !== null && range[2] !== "*") ranges.set(whole, Number(range[2]) + 1);
        if (at.time !== undefined) row[at.time] = timeOf(baseName(name), values);
      }
      for (const name of closed) {
        const known = closedName(name);
        if (known === undefined) withheldOthers = true;
        else withheld.add(known);
      }
      return row;
    },
    notices() {
      const closed = [...withheld, ...(withheldOthers ? ["others"] : [])];
      return [
        ...(closed.length === 0 ? [] : [`Attributes with password data were left out: ${listed(closed)}.`]),
        ...(cut.size === 0 ? [] : [`${listed(cut)}: not all values are shown.`]),
        ...Array.from(
          ranges,
          ([name, next]) =>
            `${shownSentence(name)} holds more values than the server gives at once. Ask for ${shownSentence(name)};range=${next}-* behind a filter.`,
        ),
        ...(leftOut.size === 0
          ? []
          : [`A result shows at most 1,000 columns. These attributes were left out: ${listed(leftOut)}.`]),
      ];
    },
  };
}
