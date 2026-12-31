/**
 * The tree: each label is a container and its values are the objects, over the last day. A value has no schema, so its
 * columns are its labels and the fields the server found in a sample of its lines.
 */
import type {
  ColumnSchema,
  Container,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeListAnswer,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { isObject, type JsonObject, objectsOf, textsOf } from "./answer";
import type { Send } from "./client";
import { isRefusal, LokiError, notLoki, refusedBeforeSend } from "./errors";
import { matcherOf, TREE_HOURS, valueOf } from "./functions";
import { isLabelName, labelName } from "./routes";
import { nowNanos } from "./times";

const MAX_NAMES = 10_000;
const MAX_DESCRIBED = 200;
const NANOS_PER_HOUR = BigInt(3_600_000_000_000);
const TOO_MANY_LABELS = "This tenant has more than 10,000 labels, more than the tree lists.";

/** The parameters of a range of the last `hours`. */
export function lastHours(hours: number): { readonly start: string; readonly end: string } {
  const end = nowNanos();
  return { start: String(end - BigInt(hours) * NANOS_PER_HOUR), end: String(end) };
}

/** The order of two texts by code point, which the default sort's code units are not. */
function byCodePoint(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

const counted = (count: number): string => count.toLocaleString("en-US");

export async function listLabels(send: Send): Promise<readonly Container[]> {
  const { data } = await send({ route: "labels", params: lastHours(TREE_HOURS) });
  const names = textsOf(data).filter(isLabelName).sort();
  if (names.length > MAX_NAMES) throw new LokiError("byte-budget-refusal", TOO_MANY_LABELS);
  return names.map((name) => ({ path: [name], name, level: 0 }));
}

/** The label a container's path holds. */
function labelOf(container: readonly string[]): string {
  const [label, ...rest] = container;
  if (label === undefined || rest.length > 0) {
    throw refusedBeforeSend("A container of Loki is one label. Nothing was sent.");
  }
  return labelName(label);
}

/** Every value of a label, by code point. An empty one is no label to the server. */
async function valuesOf(send: Send, label: string): Promise<readonly string[]> {
  const { data } = await send({ route: "labelValues", label, params: lastHours(TREE_HOURS) });
  return textsOf(data)
    .filter((value) => value !== "")
    .sort(byCodePoint);
}

export async function listValues(send: Send, container: readonly string[]): Promise<TreeListAnswer["objects"]> {
  const label = labelOf(container);
  const values = await valuesOf(send, label);
  return values.slice(0, MAX_NAMES).map((name) => ({ path: [label, name], name, kind: "value" }));
}

export async function countValues(
  send: Send,
  container: readonly string[],
): Promise<Readonly<Record<"value", KindCount>>> {
  const { length: count } = await valuesOf(send, labelOf(container));
  if (count <= MAX_NAMES) return { value: { count } };
  const sampledFrom = `the first ${counted(MAX_NAMES)} of ${counted(count)}; the others are read with a query`;
  return { value: { count: MAX_NAMES, sampledFrom } };
}

/** The fields the server detected in a sample of the lines of `query`. */
export async function detectedFields(send: Send, query: string): Promise<readonly JsonObject[]> {
  const { data } = await send({ route: "detectedFields", params: { query, ...lastHours(TREE_HOURS) } });
  if (!isObject(data)) throw notLoki();
  return objectsOf(data.fields);
}

/** The labels of the streams `query` selects. */
async function labelsOf(send: Send, query: string): Promise<readonly string[]> {
  const { data } = await send({ route: "labels", params: { ...lastHours(TREE_HOURS), query } });
  return textsOf(data).toSorted(byCodePoint);
}

/** The types the server states of a field. */
const FIELD_TYPES = new Set<unknown>(["string", "int", "float", "boolean", "duration", "bytes"]);

/** The columns of a result over lines with `labels` and `fields`, named as the result names them. */
function columnsOf(labels: readonly string[], fields: readonly JsonObject[] = []): readonly ColumnSchema[] {
  const known = new Set(labels);
  const found = fields
    .flatMap(({ label, type }) =>
      typeof label === "string" && !known.has(label)
        ? [{ name: label, type: FIELD_TYPES.has(type) ? (type as string) : "string" }]
        : [],
    )
    .sort((a, b) => byCodePoint(a.name, b.name));
  const sampled = [...labels.map((name) => ({ name, type: "label" })), ...found];
  const names = uniqueFieldNames(["time", "line", ...sampled.map(({ name }) => name)]);
  return [
    { name: "time", type: "timestamp", nullable: false, isPrimary: false },
    { name: "line", type: "string", nullable: false, isPrimary: false },
    ...sampled.map(({ type }, at) => ({
      name: names[at + 2] as string,
      type,
      nullable: true,
      isPrimary: false,
      provenance: "sampled" as const,
    })),
  ];
}

const detail = (path: readonly string[], columns: readonly ColumnSchema[]): ObjectDetail => ({
  path,
  columns,
  indexes: [],
  foreignKeys: [],
});

export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  const query = matcherOf(...valueOf(path));
  const [labels, fields] = await Promise.all([
    labelsOf(send, query),
    // An older server or a gateway may not serve it; the source of the value says why.
    detectedFields(send, query).catch((error: unknown) => {
      if (!isRefusal(error)) throw error;
      return [];
    }),
  ]);
  return detail(path, columnsOf(labels, fields));
}

export async function describeAll(
  send: Send,
  container: readonly string[],
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const label = labelOf(container);
  const [values, labels] = await Promise.all([valuesOf(send, label), labelsOf(send, `{${label}=~".+"}`)]);
  // Asked for once, for all of them: a request for each value would be as many requests.
  const columns = columnsOf(labels);
  return {
    details: values.slice(0, limit).map((value) => detail([label, value], columns)),
    ...(values.length > limit
      ? { truncated: { limit, reason: `The first ${counted(limit)} by name are described.` } }
      : {}),
  };
}
