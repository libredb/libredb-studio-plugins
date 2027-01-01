/** The tree: the queues of a broker and what else it has by name, each kind from one list. */
import type {
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  ObjectSourceDocument,
  TreeListAnswer,
} from "@libredb/provider-sdk/calls";
import { BOUNDS, counted } from "./bounds";
import type { Dialect, Kind, Listed } from "./dialect";
import { ActivemqError, refusedBeforeSend } from "./errors";
import { schemaOf } from "./rows";
import { shownSentence } from "./shown";
import type { Bridge } from "./table";
import { byCodePoint } from "./values";

const MAX_SHOWN = 200;

function shownName(name: string): string {
  const shown = shownSentence(name);
  return shown.length > MAX_SHOWN ? `${shown.slice(0, MAX_SHOWN).toWellFormed()}...` : shown;
}

function kindOf({ kinds }: Dialect, kind: string): Kind {
  const found = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
  if (found === undefined) throw refusedBeforeSend("The tree has no such kind.");
  return found;
}

/** Every object of a kind. A tree has no place for a sentence beside it, so a list that would be cut is refused. */
async function everyOne({ plural, list }: Kind, bridge: Bridge): Promise<readonly Listed[]> {
  const listed = await list(bridge);
  if (listed.length <= BOUNDS.listed) return listed;
  throw new ActivemqError(
    "byte-budget-refusal",
    `This broker has more than ${counted(BOUNDS.listed)} ${plural}, more than the tree lists.`,
  );
}

export async function listObjects(dialect: Dialect, bridge: Bridge, kind: string): Promise<TreeListAnswer["objects"]> {
  const listed = await everyOne(kindOf(dialect, kind), bridge);
  return listed
    .toSorted((a, b) => byCodePoint(a.name, b.name))
    .map(({ name, paused }) => ({
      path: [name],
      name: shownName(name),
      kind,
      ...(paused ? { status: "paused" } : {}),
    }));
}

/** The count of each kind, and the words of its refusal for one this user may not list. */
export async function countObjects({ kinds }: Dialect, bridge: Bridge): Promise<Readonly<Record<string, KindCount>>> {
  const counts = await Promise.all(
    Object.entries(kinds).map(async ([id, kind]): Promise<readonly [string, KindCount]> => {
      try {
        return [id, { count: (await everyOne(kind, bridge)).length }];
      } catch (error) {
        if (error instanceof ActivemqError && (error.kind === "permission" || error.kind === "byte-budget-refusal")) {
          return [id, { unavailable: error.message }];
        }
        throw error;
      }
    }),
  );
  return Object.fromEntries(counts);
}

/** A queue has the columns of its messages, which are the same for every queue. */
export function describeObject({ columns }: Dialect, kind: string, path: readonly string[]): ObjectDetail {
  return { path, columns: kind === "queue" ? schemaOf(columns) : [], indexes: [], foreignKeys: [] };
}

export async function describeObjects(
  dialect: Dialect,
  bridge: Bridge,
  kind: string,
  limit: number = BOUNDS.listed,
): Promise<ObjectDetailBatch> {
  const objects = await listObjects(dialect, bridge, kind);
  const details = objects.slice(0, limit).map(({ path }) => describeObject(dialect, kind, path));
  return {
    details,
    ...(objects.length > limit
      ? { truncated: { limit, reason: `The first ${counted(limit)} by name are described.` } }
      : {}),
  };
}

export async function readSource(
  dialect: Dialect,
  bridge: Bridge,
  kind: string,
  path: readonly string[],
): Promise<ObjectSourceDocument> {
  const { source } = kindOf(dialect, kind);
  if (source === undefined) throw refusedBeforeSend("A queue has no source: browse shows its messages.");
  const text = JSON.stringify(await source(bridge, path[0] ?? ""), null, 2);
  return {
    path,
    kind,
    parts: [{ id: "definition", label: "Definition", text, language: "json", form: "partial", origin: "rendered" }],
  };
}
