/**
 * An answer as rows. Every cell is text, or null for a member an object does not have.
 *
 * A Get of a list entry reads best as one row per entry with the entry's keys first, so an answer whose values are all
 * objects is a table of their members. Anything else, and every ONCE answer, is one row per node: its path and value.
 *
 * The rows asked for are taken before a cell is built, and the columns are bounded as they are found, so what a table
 * costs follows from its two limits and not from what the target sent.
 */
import type { Warning } from "@libredb/provider-sdk/calls";
import { CUTS, MAX_CELL_CHARACTERS, MAX_COLUMNS } from "./constants";
import type { GnmiAnswer, GnmiUpdate } from "./grpc-client";
import { byRequestPath, localName, moduleNamed, moduleOf, nameWithin, type Path, requestPath, visible } from "./paths";
import type { ReadRequest } from "./read-request";
import { MAY_BE_HIDDEN } from "./session";
import { cellText, isEntryList, isObject, type JsonObject, type JsonValue } from "./values";
import { withheldWarning } from "./withheld";

type Cells = readonly (string | null)[];

export interface Rows {
  readonly columns: readonly string[];
  readonly rows: readonly Cells[];
  readonly warnings: readonly Warning[];
}

type Read = Pick<ReadRequest, "way" | "limit" | "paths">;
type ShownUpdate = GnmiUpdate & { readonly value: { readonly type: string; readonly json: JsonValue } };

interface Table {
  readonly columns: readonly string[];
  readonly rows: readonly Cells[];
  /** How many rows the answer holds, and how many columns the rows shown have. */
  readonly rowsHeld: number;
  readonly columnsHeld: number;
}

function isShown(update: GnmiUpdate): update is ShownUpdate {
  return update.value?.json !== undefined;
}

/** The keys of every list entry on the path, a key two of them share qualified by its list. */
function keyCells(path: Path): [string, string][] {
  const keys = path.flatMap((element) =>
    Object.entries(element.key).map(([key, value]) => ({ list: localName(element.name), key: localName(key), value })),
  );
  const times = new Map<string, number>();
  for (const { key } of keys) times.set(key, (times.get(key) ?? 0) + 1);
  return keys.map(({ list, key, value }) => [times.get(key) === 1 ? key : `${list}.${key}`, value]);
}

/** One update's entries, and the module their members belong to where that is known. */
interface Entries {
  readonly path: Path;
  readonly entries: readonly JsonObject[];
  readonly module: string | undefined;
}

/** The entries of an object that only wraps one list, such as the answer for `/interfaces`; else the object alone. */
function entriesOf(path: Path, value: JsonObject | JsonObject[]): Entries {
  const module = moduleOf(path);
  if (Array.isArray(value)) return { path, entries: value, module };
  const members = Object.entries(value);
  const [only] = members;
  return members.length === 1 && only !== undefined && isEntryList(only[1])
    ? { path, entries: only[1], module: moduleNamed(only[0]) ?? module }
    : { path, entries: [value], module };
}

/** The one module that the members of entries under a path without any prefix name, or undefined where they name more. */
function onlyModule(all: readonly Entries[]): string | undefined {
  const modules = new Set<string>();
  for (const { entries, module } of all) {
    if (module !== undefined) continue;
    for (const entry of entries) {
      for (const name of Object.keys(entry)) {
        const own = moduleNamed(name);
        if (own !== undefined) modules.add(own);
      }
    }
  }
  const [first] = modules;
  return modules.size === 1 ? first : undefined;
}

/** The columns of a table as its rows name them, up to the bound. */
class Columns {
  private readonly places = new Map<string, number>();
  private readonly leftOut = new Set<string>();

  /** The place of the column `name`, or undefined past the bound. */
  place(name: string): number | undefined {
    const known = this.places.get(name);
    if (known !== undefined) return known;
    if (this.places.size === MAX_COLUMNS) {
      this.leftOut.add(name);
      return undefined;
    }
    this.places.set(name, this.places.size);
    return this.places.size - 1;
  }

  get names(): readonly string[] {
    return [...this.places.keys()];
  }

  get held(): number {
    return this.places.size + this.leftOut.size;
  }
}

/** The table of an answer whose values are all objects; undefined for any other answer. */
function objectTable(updates: readonly ShownUpdate[], read: Read): Table | undefined {
  const all: Entries[] = [];
  for (const { path, value } of updates) {
    const { json } = value;
    if (!isObject(json) && !isEntryList(json)) return undefined;
    all.push(entriesOf(path, json));
  }
  const shared = onlyModule(all);
  const taken: (Entries & { readonly keys: ReadonlyMap<string, string> })[] = [];
  let room = read.limit;
  for (const one of all) {
    if (room === 0) break;
    const entries = one.entries.slice(0, room);
    room -= entries.length;
    taken.push({ ...one, entries, keys: new Map(keyCells(one.path)) });
  }
  const columns = new Columns();
  // What tells the rows apart comes before any member, or a wide entry could fill the columns first.
  if (read.paths.length > 1) columns.place("path");
  for (const { keys } of taken) for (const name of keys.keys()) columns.place(name);
  const rows: (string | undefined)[][] = [];
  for (const { path, entries, keys, module = shared } of taken) {
    const start: (string | undefined)[] = [];
    const set = (row: (string | undefined)[], name: string, text: () => string): void => {
      const place = columns.place(name);
      if (place !== undefined) row[place] = text();
    };
    if (read.paths.length > 1) set(start, "path", () => visible(requestPath(path)));
    for (const [name, text] of keys) set(start, name, () => text);
    for (const entry of entries) {
      const row = [...start];
      for (const [member, value] of Object.entries(entry)) {
        const short = nameWithin(module, member);
        // An object may hold a name both with its own module's prefix and without one.
        const name = short !== member && Object.hasOwn(entry, short) ? member : short;
        const key = keys.get(name);
        // A list entry repeats its keys as members; one that differs is a member of its own.
        if (key === undefined) set(row, name, () => cellText(value));
        else if (key !== cellText(value)) set(row, `${name} (member)`, () => cellText(value));
      }
      rows.push(row);
    }
  }
  const { names, held } = columns;
  if (names.length === 0) return undefined;
  return {
    columns: names,
    rows: rows.map((row) => names.map((_name, place) => row[place] ?? null)),
    rowsHeld: all.reduce((sum, { entries }) => sum + entries.length, 0),
    columnsHeld: held,
  };
}

function nodeTable(columns: readonly string[], rows: readonly Cells[], rowsHeld: number): Table {
  return { columns, rows, rowsHeld, columnsHeld: columns.length };
}

function pathTable(updates: readonly ShownUpdate[], read: Read): Table {
  const rows = updates
    .slice(0, read.limit)
    .map(({ path, value }) => [visible(requestPath(path)), cellText(value.json)]);
  return nodeTable(["path", "value"], rows, updates.length);
}

function onceTable(updates: readonly ShownUpdate[], read: Read): Table {
  const rows = byRequestPath(updates)
    .slice(0, read.limit)
    .map(({ text, item: { value, timestamp } }) => [visible(text), cellText(value.json), value.type, timestamp]);
  return nodeTable(["path", "value", "type", "timestamp"], rows, updates.length);
}

export function rowsOf(answer: GnmiAnswer, read: Read): Rows {
  const shown = answer.updates.filter(isShown);
  const table = read.way === "once" ? onceTable(shown, read) : (objectTable(shown, read) ?? pathTable(shown, read));
  let cutCells = 0;
  const rows = table.rows.map((row) =>
    row.map((cell) => {
      if (cell === null || cell.length <= MAX_CELL_CHARACTERS) return cell;
      cutCells++;
      return cell.slice(0, MAX_CELL_CHARACTERS);
    }),
  );
  const nothing = answer.updates.length === 0 && answer.withheld.values === 0 && answer.cut === undefined;
  const messages = [
    table.rowsHeld > rows.length
      ? `${rows.length} of ${table.rowsHeld} rows are shown. Name a narrower path, or a higher "limit".`
      : undefined,
    table.columnsHeld > table.columns.length
      ? `${table.columns.length} of ${table.columnsHeld} columns are shown. Name a narrower path.`
      : undefined,
    cutCells > 0
      ? `${cutCells === 1 ? "1 cell was" : `${cutCells} cells were`} cut at ${MAX_CELL_CHARACTERS} characters.`
      : undefined,
    answer.cut === undefined
      ? undefined
      : `The answer was cut at ${CUTS[answer.cut].text}, so rows are missing. Name a narrower path.`,
    answer.cut === undefined && !answer.synced
      ? "The target ended its answer without saying it was complete, so rows may be missing."
      : undefined,
    withheldWarning(answer.withheld),
    nothing ? MAY_BE_HIDDEN : undefined,
  ];
  return {
    columns: table.columns.map(visible),
    rows,
    warnings: messages.filter((message) => message !== undefined).map((message) => ({ message })),
  };
}
