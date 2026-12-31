/**
 * The tree of the tree model: every path that has a device, each with the devices right below it. A device is a path
 * itself, so one may be the container of another. Its columns are its series.
 *
 * A container is written in the package's spelling of a path, and a device by its last node as it is.
 */
import type { ColumnSchema } from "@libredb/provider-sdk/calls";
import { IotdbError, refusedBeforeSend } from "./errors";
import { parsePath, spellPath } from "./names";
import {
  countOf,
  counted,
  lined,
  MAX_OBJECT_COLUMNS,
  MAX_LISTED,
  NOT_THERE,
  ObjectError,
  type ObjectPlace,
  type ObjectTree,
  recordsOf,
  rendered,
} from "./objects";
import { type Reader, readOne } from "./reads";

const KIND = "device";
/** The most devices read for the paths above them, since no statement answers those alone. */
const MAX_SCANNED = 1_000_000;
const TOO_MANY =
  "This server has more devices than the tree reads. Set Branch in the connection to a part of it, such as root.ln.";
const OTHER_DEVICE = "The server answered about another device than the one that was asked for.";
/** The members of a series whose text holds an object of its own. */
const OBJECTS: ReadonlySet<string> = new Set(["Tags", "Attributes"]);

/** Orders by code unit, whatever the machine's language is. */
const byName = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);

function nodesOf(container: string): readonly string[] {
  const nodes = parsePath(container);
  if (nodes === undefined) throw refusedBeforeSend("This is no path of IoTDB. Nothing was sent.");
  return nodes;
}

const deviceOf = ({ container, name }: ObjectPlace): string => spellPath([...nodesOf(container), name]);

/** The last node of `path`, which has to lie right below `parent`: the server read the name as something else if not. */
function nodeBelow(parent: string, path: unknown): string | undefined {
  const nodes = parsePath(String(path));
  if (nodes !== undefined && spellPath(nodes.slice(0, -1)) !== parent) throw new ObjectError(OTHER_DEVICE);
  return nodes?.at(-1);
}

/** The series of a device, or a failure where there are more than are read. */
async function seriesOf(read: Reader, place: ObjectPlace): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const most = MAX_OBJECT_COLUMNS + 1;
  const device = deviceOf(place);
  const series = recordsOf(await read.whole(`SHOW TIMESERIES ${device}.* LIMIT ${most}`, most));
  for (const { Timeseries: path } of series) nodeBelow(device, path);
  return series;
}

async function deviceRow(read: Reader, place: ObjectPlace): Promise<Readonly<Record<string, unknown>>> {
  const [row] = recordsOf(await read.whole(`SHOW DEVICES ${deviceOf(place)}`, 1));
  if (row === undefined) throw new ObjectError(NOT_THERE);
  if (nodeBelow(spellPath(nodesOf(place.container)), row.Device) !== place.name) throw new ObjectError(OTHER_DEVICE);
  return row;
}

/** A text the server writes an object in, as that object, and any other as it is. */
function objectIn(text: unknown): unknown {
  try {
    return typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    return text;
  }
}

/** The tree below `branch`. */
export function deviceTree(branch: readonly string[]): ObjectTree {
  const top = spellPath(branch);
  const above = branch.length > 1 ? spellPath(branch.slice(0, -1)) : undefined;
  /** The devices of a container as a statement names them; the path above the branch has the branch's own alone. */
  const devicesOf = (container: string): string => {
    const spelled = spellPath(nodesOf(container));
    return spelled === above ? top : `${spelled}.*`;
  };

  return {
    async containers(read) {
      const parents = new Set<string>();
      let devices = 0;
      const take = (row: readonly unknown[], places: ReadonlyMap<string, number>): void => {
        devices += 1;
        const nodes = parsePath(String(row[places.get("Device") ?? -1]));
        // A device the package cannot name again, such as one with a node of no character, has no place in the tree.
        if (nodes !== undefined && nodes.length > 1) parents.add(spellPath(nodes.slice(0, -1)));
        if (devices > MAX_SCANNED || parents.size > MAX_LISTED) throw new IotdbError("query", TOO_MANY);
      };
      try {
        await read.each(`SHOW DEVICES ${top}.**`, take);
        if (above !== undefined) await read.each(`SHOW DEVICES ${top}`, take);
      } catch (error) {
        const isTooLarge = error instanceof IotdbError && error.kind === "byte-budget-refusal";
        throw isTooLarge ? new IotdbError("query", TOO_MANY) : error;
      }
      return {
        containers: [...parents].toSorted(byName).map((name) => ({ path: [name], name, level: 0 })),
      };
    },

    async count(read, container) {
      const devices = devicesOf(container);
      const count = countOf(await readOne(read, `COUNT DEVICES ${devices}`));
      if (count === undefined) return { [KIND]: { unavailable: "The server answered no number of devices." } };
      if (count <= MAX_LISTED) return { [KIND]: { count } };
      return {
        [KIND]: {
          count: MAX_LISTED,
          sampledFrom: `${counted(MAX_LISTED)} of ${counted(count)} devices; SHOW DEVICES ${devices} WHERE DEVICE CONTAINS '...' in the editor finds the rest`,
        },
      };
    },

    async list(read, container, kind) {
      if (kind !== KIND) throw refusedBeforeSend("The tree of IoTDB holds no such kind. Nothing was sent.");
      const parent = spellPath(nodesOf(container));
      const answer = await read.whole(`SHOW DEVICES ${devicesOf(container)} LIMIT ${MAX_LISTED}`, MAX_LISTED);
      return recordsOf(answer)
        .flatMap((row) => {
          const name = nodeBelow(parent, row.Device);
          const aligned = row.IsAligned === "true";
          return name === undefined
            ? []
            : [{ path: [container, name], name, kind, ...(aligned ? { status: "aligned" } : {}) }];
        })
        .toSorted((one, other) => byName(one.name, other.name));
    },

    async columns(read, place) {
      await deviceRow(read, place);
      const series = await seriesOf(read, place);
      if (series.length > MAX_OBJECT_COLUMNS) {
        throw new ObjectError(
          `This device has more than ${counted(MAX_OBJECT_COLUMNS)} series, more than the tree describes. SHOW TIMESERIES in the editor lists them.`,
        );
      }
      const columns = series.flatMap(({ Timeseries: path, DataType: type }): ColumnSchema[] => {
        const name = parsePath(String(path))?.at(-1);
        return name === undefined || typeof type !== "string" ? [] : [{ name, type, nullable: true, isPrimary: false }];
      });
      return [
        { name: "Time", type: "TIMESTAMP", nullable: false, isPrimary: true },
        ...columns.toSorted((one, other) => byName(one.name, other.name)),
      ];
    },

    parts: () => [
      {
        id: "series",
        label: "Series",
        read: async (read, place) => {
          const series = (await seriesOf(read, place)).map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([name, value]) => [name, OBJECTS.has(name) ? objectIn(value) : value]),
            ),
          );
          return lined(series, MAX_OBJECT_COLUMNS, "series");
        },
      },
      { id: "device", label: "Device", read: async (read, place) => rendered(await deviceRow(read, place)) },
    ],
  };
}
