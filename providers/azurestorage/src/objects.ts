/**
 * The tree: the containers, tables and queues of the account, each list asked of a service of its own. A service the
 * sign-in may not ask, or that does not answer, is told for its kind, and the other two stay.
 *
 * A table states no columns: each entity has properties of its own, so those beside the three every entity has are
 * read from the first entities, and are marked so.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  ObjectSourceDocument,
  ObjectSourcePart,
} from "@libredb/provider-sdk/calls";
import { type Answer, listedObjects } from "./answer";
import { METADATA_PREFIX, type Send } from "./client";
import { typeWord } from "./columns";
import { askEntities, cellsOfEntity, continuation } from "./entities";
import { AzureError, isRefusal, notAzure, refusedBeforeSend } from "./errors";
import { blobIn, nameIn } from "./names";
import { previewOf } from "./preview";
import type { EntityPlace, Resource } from "./requests";
import { isoOfDate } from "./times";
import { type Listed, nameOf, readList } from "./xml";

export type Kind = Resource["kind"];
export const KINDS: readonly Kind[] = ["container", "table", "queue"];

/** The most names of one kind shown, and the most requests for them. */
const MOST_SHOWN = 10_000;
const MOST_REQUESTS = 100;
/** The most names one request of each kind answers. */
export const NAMES_PER_REQUEST: Readonly<Record<Kind, number>> = { container: 5_000, table: 1_000, queue: 5_000 };
const MOST_DESCRIBED = 1_000;
const SAMPLED_ENTITIES = 100;
const SAMPLE_REQUESTS = 3;

const counted = (count: number): string => count.toLocaleString("en-US");

/** One answer of a list of names; only containers can be asked for by a prefix. */
export async function askNames(
  send: Send,
  kind: Kind,
  count: number,
  place?: string,
  prefix = "",
): Promise<Listed<string>> {
  if (kind === "table") {
    const { text, headers } = await send({ row: "tables", count, ...(place === undefined ? {} : { next: place }) });
    const items = listedObjects(text).map(({ TableName: name }) => {
      if (typeof name !== "string" || name === "") throw notAzure("table");
      return name;
    });
    return { items, next: continuation(headers, "nexttablename") };
  }
  const marker = place === undefined ? {} : { marker: place };
  if (kind === "container") {
    const { bytes } = await send({ row: "containers", count, ...(prefix === "" ? {} : { prefix }), ...marker });
    return readList(bytes, {
      service: "blob",
      list: "Containers",
      items: ["Container"],
      read: (element) => nameOf(element, "blob"),
    });
  }
  const { bytes } = await send({ row: "queues", count, ...marker });
  return readList(bytes, {
    service: "queue",
    list: "Queues",
    items: ["Queue"],
    read: (element) => nameOf(element, "queue"),
  });
}

/** The names of one kind, up to one more than is shown. */
async function namesOf(send: Send, kind: Kind, only?: Resource): Promise<readonly string[]> {
  if (only !== undefined) {
    if (only.kind === kind) return [only.name];
    throw refusedBeforeSend(`This connection reads ${only.kind}s/${only.name} alone.`);
  }
  const names = new Set<string>();
  let place: string | undefined;
  for (let requests = 1; ; requests += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each request goes on from the place the one before it answered.
    const { items, next } = await askNames(send, kind, NAMES_PER_REQUEST[kind], place);
    for (const name of items) names.add(name);
    if (next === undefined || names.size > MOST_SHOWN) return [...names];
    if (next === place || requests === MOST_REQUESTS) {
      throw new AzureError("database", `The list of ${kind}s did not come to an end, so it was stopped.`);
    }
    place = next;
  }
}

/** Whether one service's failure leaves the others to be told: it refused, or it is not there. */
export const isOfOneService = (error: unknown): error is AzureError =>
  isRefusal(error) || (error instanceof AzureError && (error.kind === "connection" || error.kind === "timeout"));

/** `ask` of each kind at once; the failures where none was answered are the first of them. */
async function askEach<Answered>(
  ask: (kind: Kind) => Promise<Answered>,
): Promise<readonly (readonly [Kind, Answered | AzureError])[]> {
  const answers = await Promise.all(
    KINDS.map(async (kind) => {
      try {
        return [kind, await ask(kind)] as const;
      } catch (error) {
        if (isOfOneService(error)) return [kind, error] as const;
        throw error;
      }
    }),
  );
  const failures = answers.map(([, answer]) => answer).filter((answer) => answer instanceof AzureError);
  if (failures.length === answers.length) throw failures[0];
  return answers;
}

export async function countKinds(send: Send, only?: Resource): Promise<Readonly<Record<string, KindCount>>> {
  if (only !== undefined) {
    const unavailable = `This connection reads ${only.kind}s/${only.name} alone.`;
    return Object.fromEntries(KINDS.map((kind) => [kind, kind === only.kind ? { count: 1 } : { unavailable }]));
  }
  const answers = await askEach((kind) => namesOf(send, kind));
  return Object.fromEntries(
    answers.map(([kind, names]): [string, KindCount] => {
      if (names instanceof AzureError) return [kind, { unavailable: names.message }];
      if (names.length <= MOST_SHOWN) return [kind, { count: names.length }];
      return [kind, { count: MOST_SHOWN, sampledFrom: `the first ${counted(MOST_SHOWN)}, the most the tree shows` }];
    }),
  );
}

const isKind = (kind: string): kind is Kind => KINDS.some((known) => known === kind);

export async function listKind(send: Send, kind: string, only?: Resource): Promise<readonly DatabaseObject[]> {
  if (!isKind(kind)) throw refusedBeforeSend("The tree lists containers, tables and queues.");
  const names = await namesOf(send, kind, only);
  return names.slice(0, MOST_SHOWN).map((name) => ({ path: [name], name, kind }));
}

const THREE: readonly ColumnSchema[] = [
  { name: "PartitionKey", type: "string", nullable: false, isPrimary: true },
  { name: "RowKey", type: "string", nullable: false, isPrimary: true },
  { name: "Timestamp", type: "datetime", nullable: false, isPrimary: false },
];

const detailOf = (name: string, more: readonly ColumnSchema[] = []): ObjectDetail => ({
  path: [name],
  columns: [...THREE, ...more],
  indexes: [],
  foreignKeys: [],
});

/** A table with the properties of its first entities. */
async function describeTable(send: Send, table: string): Promise<ObjectDetail> {
  const types = new Map<string, Set<string>>();
  let next: EntityPlace | undefined;
  for (let requests = 1; requests <= SAMPLE_REQUESTS; requests += 1) {
    const asked = { table, count: SAMPLED_ENTITIES, ...(next === undefined ? {} : { next }) };
    // oxlint-disable-next-line no-await-in-loop -- a further request is sent only after an answer without an entity.
    const answer = await askEntities(send, asked);
    for (const entity of answer.items) {
      for (const [name, { type }] of cellsOfEntity(entity)) {
        const seen = types.get(name) ?? new Set();
        if (type !== undefined) seen.add(type);
        types.set(name, seen);
      }
    }
    next = answer.next;
    if (answer.items.length > 0 || next === undefined) break;
  }
  for (const { name } of THREE) types.delete(name);
  return detailOf(
    table,
    [...types].map(([name, seen]) => ({
      name,
      type: typeWord(seen) || "unknown",
      nullable: true,
      isPrimary: false,
      provenance: "sampled",
    })),
  );
}

export function describeOne(send: Send, kind: string, path: readonly string[]): Promise<ObjectDetail> {
  const name = nameIn(path);
  if (kind === "table") return describeTable(send, name);
  return Promise.resolve({ path: [name], columns: [], indexes: [], foreignKeys: [] });
}

/** Every table by the three properties each entity has: a sample would be one request for each. */
export async function describeAll(
  send: Send,
  kind: string,
  limit = MOST_DESCRIBED,
  only?: Resource,
): Promise<ObjectDetailBatch> {
  if (kind !== "table") return { details: [] };
  const names = await namesOf(send, "table", only);
  return {
    details: names.slice(0, limit).map((name) => detailOf(name)),
    ...(names.length > limit
      ? { truncated: { limit, reason: `The first ${counted(limit)} tables are described.` } }
      : {}),
  };
}

/** What a header says, by the name a property has in the Source tab. */
type Properties = readonly (readonly [name: string, header: string, form?: "date" | "number" | "flag"])[];

const CONTAINER_PROPERTIES: Properties = [
  ["modified", "last-modified", "date"],
  ["etag", "etag"],
  ["lease_state", "x-ms-lease-state"],
  ["lease_status", "x-ms-lease-status"],
  ["immutability_policy", "x-ms-has-immutability-policy", "flag"],
  ["legal_hold", "x-ms-has-legal-hold", "flag"],
];
const BLOB_PROPERTIES: Properties = [
  ["size", "content-length", "number"],
  ["created", "x-ms-creation-time", "date"],
  ["modified", "last-modified", "date"],
  ["etag", "etag"],
  ["version_id", "x-ms-version-id"],
  ["blob_type", "x-ms-blob-type"],
  ["content_type", "content-type"],
  ["content_encoding", "content-encoding"],
  ["content_language", "content-language"],
  ["content_disposition", "content-disposition"],
  ["cache_control", "cache-control"],
  ["content_md5", "content-md5"],
  ["tier", "x-ms-access-tier"],
  ["tier_inferred", "x-ms-access-tier-inferred", "flag"],
  ["tier_changed", "x-ms-access-tier-change-time", "date"],
  ["archive_status", "x-ms-archive-status"],
  ["lease_state", "x-ms-lease-state"],
  ["lease_status", "x-ms-lease-status"],
  ["encrypted", "x-ms-server-encrypted", "flag"],
];
const QUEUE_PROPERTIES: Properties = [["approximate_messages", "x-ms-approximate-messages-count", "number"]];

function propertiesOf({ headers }: Answer, properties: Properties): Readonly<Record<string, unknown>> {
  const found: Record<string, unknown> = {};
  for (const [name, header, form] of properties) {
    const value = headers.get(header);
    if (value === undefined) continue;
    if (form === "date") found[name] = isoOfDate(value);
    else if (form === "number" && /^\d{1,15}$/.test(value)) found[name] = Number(value);
    else if (form === "flag" && (value === "true" || value === "false")) found[name] = value === "true";
    else found[name] = value;
  }
  return found;
}

const jsonPart = (id: string, label: string, value: unknown): Extract<ObjectSourcePart, { text: string }> => ({
  id,
  label,
  text: JSON.stringify(value, null, 2),
  language: "json",
  form: "partial",
  origin: "rendered",
});

const PROPERTIES = { id: "properties", label: "Properties" } as const;
const METADATA = { id: "metadata", label: "Metadata" } as const;
/** The most characters of one header the transport hands back. */
const HEADER_MAX = 1_024;
const METADATA_CUT = "The metadata is longer than Studio reads here, so a part of it is cut or missing.";

function metadataPart({ headers, headersCut }: Answer): ObjectSourcePart {
  const metadata = Object.fromEntries(
    [...headers]
      .filter(([name]) => name.startsWith(METADATA_PREFIX))
      .map(([name, value]) => [name.slice(METADATA_PREFIX.length), value]),
  );
  if (Object.keys(metadata).length === 0) {
    return headersCut
      ? { ...METADATA, unavailable: METADATA_CUT }
      : { ...METADATA, unavailable: "It has no metadata.", statement: true };
  }
  const part = jsonPart(METADATA.id, METADATA.label, metadata);
  return headersCut ? { ...part, truncated: { limit: HEADER_MAX, reason: METADATA_CUT } } : part;
}

type Parts = readonly [ObjectSourcePart, ...ObjectSourcePart[]];

/** What `send` answers, or the part that says why this sign-in may not read it. */
async function askProperties(ask: Promise<Answer>): Promise<Answer | Parts> {
  try {
    return await ask;
  } catch (error) {
    if (isRefusal(error) && error.kind === "permission") return [{ ...PROPERTIES, unavailable: error.message }];
    throw error;
  }
}

async function partsOf(send: Send, kind: string, path: readonly string[]): Promise<Parts> {
  switch (kind) {
    case "container": {
      const name = nameIn(path);
      const answer = await askProperties(send({ row: "container", container: name }));
      if (!("headers" in answer)) return answer;
      // The service leaves the header out of a container nobody reads without a sign-in.
      const access = { public_access: answer.headers.get("x-ms-blob-public-access") ?? "none" };
      const properties = { name, ...access, ...propertiesOf(answer, CONTAINER_PROPERTIES) };
      return [jsonPart(PROPERTIES.id, PROPERTIES.label, properties), metadataPart(answer)];
    }
    case "queue": {
      const name = nameIn(path);
      const answer = await askProperties(send({ row: "queue", queue: name }));
      if (!("headers" in answer)) return answer;
      const properties = { name, ...propertiesOf(answer, QUEUE_PROPERTIES) };
      return [jsonPart(PROPERTIES.id, PROPERTIES.label, properties), metadataPart(answer)];
    }
    case "blob": {
      const address = blobIn(path);
      const answer = await askProperties(send({ row: "blob", ...address }));
      if (!("headers" in answer)) return answer;
      const properties = { name: address.blob, ...propertiesOf(answer, BLOB_PROPERTIES) };
      return [
        jsonPart(PROPERTIES.id, PROPERTIES.label, properties),
        metadataPart(answer),
        await previewOf(send, address, answer),
      ];
    }
    default:
      throw refusedBeforeSend("A table has no source.");
  }
}

export async function readSource(send: Send, kind: string, path: readonly string[]): Promise<ObjectSourceDocument> {
  return { path, kind, parts: await partsOf(send, kind, path) };
}
