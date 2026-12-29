/**
 * The tree: the services and the nodes of the datacenter, flat. A service's rows are its instances, whose columns are
 * the package's own (rows.ts), so a description asks the server for nothing.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { nodesIn, servicesIn } from "./answers";
import type { Send, Whole } from "./client";
import { ConsulError, isOfOneAnswer, refusedBeforeSend } from "./errors";
import { compareNames, nameRefusal } from "./keys";
import { NO_TOKEN } from "./notices";
import { INSTANCE_TYPES } from "./rows";

const MAX_NAMES = 10_000;
const COUNT = (value: number): string => value.toLocaleString("en-US");

const KINDS = ["service", "node"] as const;
type Kind = (typeof KINDS)[number];

interface Listed {
  /** In the order of their bytes. */
  readonly names: readonly string[];
  readonly whole: Whole;
}

async function listOf(send: Send, kind: Kind): Promise<Listed> {
  const { body, whole } = await send({ name: kind === "service" ? "services" : "nodes" });
  const names = kind === "service" ? servicesIn(body).map(([name]) => name) : nodesIn(body).map(({ node }) => node);
  if (names.length > MAX_NAMES) {
    throw new ConsulError(
      "query",
      `This datacenter has more than ${COUNT(MAX_NAMES)} ${kind}s, more than the tree lists. Use catalog ${kind}s in the editor.`,
    );
  }
  // A name that is no text comes with another character in its place, so two of them may be one here.
  return { names: [...new Set(names)].filter((name) => name !== "").sort(compareNames), whole };
}

function kindOf(kind: string): Kind {
  const known = KINDS.find((each) => each === kind);
  if (known === undefined) throw refusedBeforeSend("The tree of Consul has services and nodes alone.");
  return known;
}

/** The name a path of the tree holds. */
export function nameOf(path: readonly string[]): string {
  const [name = "", ...rest] = path;
  const wrong = rest.length > 0 ? "A service or a node is named by its name alone." : nameRefusal(name);
  if (wrong !== undefined) throw refusedBeforeSend(wrong);
  return name;
}

export async function countObjects(send: Send): Promise<Readonly<Record<string, KindCount>>> {
  const counts = await Promise.all(
    KINDS.map(async (kind): Promise<[string, KindCount]> => {
      try {
        const { names, whole } = await listOf(send, kind);
        // Nothing this token may read is not the same as nothing.
        if (names.length === 0 && whole !== "yes") {
          return [kind, { unavailable: whole === "no" ? `This token may not read any ${kind}.` : NO_TOKEN }];
        }
        return [kind, { count: names.length }];
      } catch (error) {
        if (!isOfOneAnswer(error) && !(error instanceof ConsulError && error.kind === "query")) throw error;
        return [kind, { unavailable: error.message }];
      }
    }),
  );
  return Object.fromEntries(counts);
}

export async function listObjects(send: Send, kind: string): Promise<readonly DatabaseObject[]> {
  const known = kindOf(kind);
  return (await listOf(send, known)).names.map((name) => ({ path: [name], name, kind: known }));
}

/** What an instance always has: the others are empty where the service states none. */
const ALWAYS: ReadonlySet<string> = new Set(["service", "node", "status", "passing", "warning", "critical", "tags"]);

const COLUMNS: readonly ColumnSchema[] = Object.freeze(
  Object.entries(INSTANCE_TYPES).map(([name, type]) =>
    Object.freeze({ name, type, nullable: !ALWAYS.has(name), isPrimary: false }),
  ),
);

const detailOf = (kind: Kind, path: readonly string[]): ObjectDetail => ({
  path,
  columns: kind === "service" ? COLUMNS : [],
  indexes: [],
  foreignKeys: [],
});

export function describeObject(kind: string, path: readonly string[]): ObjectDetail {
  nameOf(path);
  return detailOf(kindOf(kind), path);
}

export async function describeObjects(send: Send, kind: string, limit = MAX_NAMES): Promise<ObjectDetailBatch> {
  const known = kindOf(kind);
  const { names } = await listOf(send, known);
  return {
    details: names.slice(0, limit).map((name) => detailOf(known, [name])),
    ...(names.length > limit
      ? { truncated: { limit, reason: `The first ${COUNT(limit)} ${known}s by name are described.` } }
      : {}),
  };
}
