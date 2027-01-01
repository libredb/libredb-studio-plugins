/** A listed blob as a row, each thing it may have under a column of its own. */
import type { XmlElement } from "@libredb/provider-sdk/xml";
import type { JsonObject } from "./answer";
import type { Send } from "./client";
import type { Cell, Cells } from "./columns";
import type { AzureRequest } from "./requests";
import { isoOfDate } from "./times";
import { childOf, metadataOf, nameOf, readList, textOf } from "./xml";

/** The columns every list has, and those each word of `include` adds, with their types. */
const ALWAYS = {
  name: "string",
  kind: "string",
  size: "number",
  modified: "datetime",
  content_type: "string",
  tier: "string",
  blob_type: "string",
};
const VERSION = { version_id: "string", current: "boolean" };
const DELETED = { deleted: "boolean", deleted_at: "datetime", days_left: "number" };
const ASKED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  snapshots: { snapshot: "string" },
  versions: VERSION,
  deleted: DELETED,
  metadata: { metadata: "object" },
};

/** The columns of a list by their names, each with its type. */
export const blobColumns = (include: readonly string[] = []): Readonly<Record<string, string>> =>
  Object.assign({}, ALWAYS, ...Object.keys(ASKED).map((word) => (include.includes(word) ? ASKED[word] : {})));

const numberOf = (text: string | undefined): number | undefined =>
  text !== undefined && /^\d{1,15}$/.test(text) ? Number(text) : undefined;
const dateOf = (text: string | undefined): string | undefined => (text === undefined ? undefined : isoOfDate(text));
/** A word the service writes only where it is true. */
const isTrue = (text: string | undefined): true | undefined => (text === "true" ? true : undefined);

function itemOf(element: XmlElement): JsonObject {
  const name = nameOf(element, "blob");
  if (element.name === "BlobPrefix") return { name, kind: "folder" };
  const properties = childOf(element, "Properties");
  return {
    name,
    kind: textOf(properties, "ResourceType") === "directory" ? "directory" : "blob",
    size: numberOf(textOf(properties, "Content-Length")),
    modified: dateOf(textOf(properties, "Last-Modified")),
    content_type: textOf(properties, "Content-Type"),
    tier: textOf(properties, "AccessTier"),
    blob_type: textOf(properties, "BlobType"),
    snapshot: textOf(element, "Snapshot"),
    version_id: textOf(element, "VersionId"),
    current: isTrue(textOf(element, "IsCurrentVersion")),
    deleted: isTrue(textOf(element, "Deleted")),
    deleted_at: dateOf(textOf(properties, "DeletedTime")),
    days_left: numberOf(textOf(properties, "RemainingRetentionDays")),
    metadata: metadataOf(element),
  };
}

/** The cells of a listed item under `columns`. */
export function cellsOfBlob(item: JsonObject, columns: Readonly<Record<string, string>>): Cells {
  const cells = new Map<string, Cell>();
  for (const [name, type] of Object.entries(columns)) {
    if (item[name] !== undefined) cells.set(name, { value: item[name], type });
  }
  return cells;
}

/** Blobs, and folders where a delimiter is asked with, and the place the list goes on from. */
export async function askBlobs(send: Send, asked: Omit<AzureRequest<"blobs">, "row">, withinMs?: number) {
  const { bytes } = await send({ row: "blobs", ...asked }, withinMs);
  const { items, next } = readList(bytes, {
    service: "blob",
    list: "Blobs",
    items: ["Blob", "BlobPrefix"],
    read: itemOf,
  });
  return { items, next, bytes: bytes.length };
}
