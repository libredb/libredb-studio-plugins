/**
 * The tree: the org's objects in four folders, since an org has no level between, each with its fields. The names and
 * the numbers all come from one list (describes.ts).
 */
import {
  applySourceBound,
  indentedJson,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
  type ObjectSourceDocument,
  SOURCE_CHARACTER_LIMIT,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import type { CallSends, Describes } from "./describes";
import type { Description } from "./description";
import { refusedBeforeSend } from "./errors";
import { type Kind, KINDS } from "./object-list";

const NOTHING_TO_READ =
  "The user this app runs as may read no object. Give it a permission set with Read on the objects Studio may see.";

function kindNamed(kind: string): Kind {
  const known = KINDS.find((each) => each === kind);
  if (known === undefined) throw refusedBeforeSend("Salesforce's tree has no such folder. Nothing was sent.");
  return known;
}

/** The name a path of the tree holds. */
function objectOf(path: readonly string[]): string {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of Salesforce is named by its API name alone. Nothing was sent.");
  }
  return name;
}

const detailOf = (name: string, { columns, foreignKeys }: Description): ObjectDetail => ({
  path: [name],
  columns: [...columns],
  indexes: columns
    .filter(({ isPrimary }) => isPrimary)
    .map((column) => ({ name: column.name, columns: [column.name], unique: true, constraint: "primary-key" })),
  foreignKeys: [...foreignKeys],
});

async function countEach(describes: Describes, signal: AbortSignal): Promise<Readonly<Record<string, KindCount>>> {
  const objects = await describes.list(signal);
  const count = (kind: Kind): KindCount =>
    objects.length === 0
      ? { unavailable: NOTHING_TO_READ }
      : { count: objects.filter((each) => each.kind === kind).length };
  return Object.fromEntries(KINDS.map((kind) => [kind, count(kind)]));
}

async function describeKind(
  describes: Describes,
  { kind, limit }: { readonly kind: string; readonly limit?: number },
  sends: CallSends,
): Promise<ObjectDetailBatch> {
  const { described, reason } = await describes.many(kindNamed(kind), limit, sends);
  return {
    details: described.map(([name, description]) => detailOf(name, description)),
    ...(reason === undefined ? {} : { truncated: { limit: described.length, reason } }),
  };
}

export async function answerTree(describes: Describes, request: TreeRequest, sends: CallSends): Promise<TreeAnswer> {
  switch (request.action) {
    case "containers":
      return { containers: [] };
    case "count":
      return { counts: await countEach(describes, sends.signal) };
    case "list": {
      const kind = kindNamed(request.kind);
      const objects = await describes.list(sends.signal);
      return {
        objects: objects.filter((each) => each.kind === kind).map(({ name }) => ({ path: [name], name, kind })),
      };
    }
    case "describe": {
      const name = objectOf(request.path);
      return { detail: detailOf(name, await describes.one(name, sends)) };
    }
    case "describeMany":
      return describeKind(describes, request, sends);
  }
}

/** What Salesforce describes of an object beside its columns, as JSON. No text of it makes the object again. */
export async function readSource(
  describes: Describes,
  path: readonly string[],
  kind: string,
  sends: CallSends,
): Promise<ObjectSourceDocument> {
  const { source } = await describes.one(objectOf(path), sends);
  const { text, truncated } = applySourceBound(indentedJson(JSON.parse(source)), SOURCE_CHARACTER_LIMIT);
  const part = { id: "description", label: "Description", text, language: "json", form: "partial" } as const;
  return {
    path,
    kind,
    parts: [{ ...part, origin: "rendered", ...(truncated === undefined ? {} : { truncated }) }],
  };
}
