/**
 * The tree: each stream field is a container and its values are the objects, over the last day. A value has no schema,
 * so its columns are the fields its lines have.
 */
import type {
  ColumnSchema,
  Container,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeListAnswer,
} from "@libredb/provider-sdk/calls";
import { type Counted, countedOf } from "./answer";
import type { Send } from "./client";
import { byCodePoint, columnNamer, inOrder } from "./columns";
import { refusedBeforeSend, VictoriaLogsError } from "./errors";
import { filterOf, nameIn, TREE_HOURS, valueOf } from "./functions";
import type { RouteName } from "./routes";
import { isoNanos, nowNanos } from "./times";

const MAX_NAMES = 10_000;
const MAX_DESCRIBED = 200;
const MAX_COLUMNS = 1_000;
const NANOS_PER_HOUR = BigInt(3_600_000_000_000);
const TOO_MANY_FIELDS = "This tenant has more than 10,000 stream fields, more than the tree lists.";

/** The parameters of a range of the last `hours`. */
export function lastHours(hours: number): { readonly start: string; readonly end: string } {
  const end = nowNanos();
  return { start: isoNanos(end - BigInt(hours) * NANOS_PER_HOUR), end: isoNanos(end) };
}

const counted = (count: number): string => count.toLocaleString("en-US");

/** The names a list answers for the lines of `query` in the last day, each with the number of those that have it. */
async function namesOf(send: Send, route: Extract<RouteName, "fields" | "lineFields">, query: string) {
  return countedOf((await send({ route, params: { query, ...lastHours(TREE_HOURS) } })).data);
}

/** The stream fields of the last day. */
export async function listFields(send: Send): Promise<readonly Container[]> {
  const names = (await namesOf(send, "fields", "*")).map(({ value }) => value).sort(byCodePoint);
  if (names.length > MAX_NAMES) throw new VictoriaLogsError("byte-budget-refusal", TOO_MANY_FIELDS);
  return names.map((name) => ({ path: [name], name, level: 0 }));
}

/** The stream field a container's path holds. */
function fieldOf(container: readonly string[]): string {
  const [field, ...rest] = container;
  if (field === undefined || rest.length > 0) {
    throw refusedBeforeSend("A container of VictoriaLogs is one stream field. Nothing was sent.");
  }
  return field;
}

interface Values {
  /** By code point, at most as many as the tree lists. */
  readonly values: readonly Counted[];
  /** Whether there are more, which the server chose these from. Then it counts the lines of none. */
  readonly cut: boolean;
}

async function valuesOf(send: Send, field: string): Promise<Values> {
  const limit = MAX_NAMES + 1;
  const params = { query: "*", field, limit: String(limit), ...lastHours(TREE_HOURS) };
  const listed = countedOf((await send({ route: "values", params })).data);
  const values = listed.toSorted((a, b) => byCodePoint(a.value, b.value));
  return { values: values.slice(0, MAX_NAMES), cut: listed.length >= limit };
}

export async function listValues(send: Send, container: readonly string[]): Promise<TreeListAnswer["objects"]> {
  const field = fieldOf(container);
  const { values, cut } = await valuesOf(send, field);
  return values.map(({ value: name, hits }) => ({
    path: [field, name],
    name,
    kind: "value",
    ...(cut ? {} : { rowCount: hits }),
  }));
}

export async function countValues(
  send: Send,
  container: readonly string[],
): Promise<Readonly<Record<"value", KindCount>>> {
  const { values, cut } = await valuesOf(send, fieldOf(container));
  if (!cut) return { value: { count: values.length } };
  const sampledFrom = `${counted(MAX_NAMES)} of more values, which the server chose; find the others with a query`;
  return { value: { count: MAX_NAMES, sampledFrom } };
}

/** The fields of the lines of `query`, each with the number of lines that have it. */
export const lineFieldsOf = (send: Send, query: string): Promise<readonly Counted[]> =>
  namesOf(send, "lineFields", query);

/** The columns of a result over lines with `fields`, named as the result names them. */
function columnsOf(fields: ReadonlyMap<string, { readonly nullable: boolean }>): readonly ColumnSchema[] {
  const nameOf = columnNamer();
  const others = inOrder(fields.keys()).slice(0, MAX_COLUMNS - 2);
  const isSparse = (field: string): boolean => fields.get(field)?.nullable ?? true;
  return [
    { name: nameOf("_time"), type: "timestamp", nullable: false, isPrimary: false },
    { name: nameOf("_msg"), type: "string", nullable: isSparse("_msg"), isPrimary: false },
    ...others.map((field) => ({
      name: nameOf(field),
      type: "string",
      nullable: isSparse(field),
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
  const fields = await lineFieldsOf(send, filterOf(...valueOf(path)));
  const lines = fields.find(({ value }) => value === "_time")?.hits ?? 0;
  return detail(path, columnsOf(new Map(fields.map(({ value, hits }) => [value, { nullable: hits < lines }]))));
}

export async function describeAll(
  send: Send,
  container: readonly string[],
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const field = fieldOf(container);
  // The fields are asked for once, for all of the values: a request for each would be as many requests.
  const [{ values }, fields] = await Promise.all([
    valuesOf(send, field),
    namesOf(send, "fields", `{${nameIn(field)}!=""}`),
  ]);
  const columns = columnsOf(new Map(fields.map(({ value }) => [value, { nullable: value !== field }])));
  return {
    details: values.slice(0, limit).map(({ value }) => detail([field, value], columns)),
    ...(values.length > limit
      ? { truncated: { limit, reason: `The first ${counted(limit)} by name are described.` } }
      : {}),
  };
}
