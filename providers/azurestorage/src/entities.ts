/**
 * An entity of a table as a row. The service writes a value's type beside it where JSON does not tell it, and a whole
 * number of 64 bits as a text, which becomes a number where a double holds it.
 */
import type { JsonObject } from "./answer";
import { listedObjects } from "./answer";
import type { Send } from "./client";
import type { Cell, Cells } from "./columns";
import type { AzureRequest, EntityPlace } from "./requests";

/** The properties every entity has, which stand first. */
export const SYSTEM_PROPERTIES = ["PartitionKey", "RowKey", "Timestamp"] as const;

const OWN_MEMBER = "odata.";
const TYPE_OF = "@odata.type";
const TYPE_PREFIX = "Edm.";

function typed(value: unknown, annotated: unknown, name: string): Cell {
  if (value === null) return { value, type: undefined };
  if (typeof annotated !== "string") return { value, type: name === "Timestamp" ? "datetime" : typeof value };
  const word = annotated.startsWith(TYPE_PREFIX) ? annotated.slice(TYPE_PREFIX.length).toLowerCase() : annotated;
  if (word === "double") return { value, type: "number" };
  if (word !== "int64" || typeof value !== "string" || !/^-?\d+$/.test(value)) return { value, type: word };
  return { value: Number.isSafeInteger(Number(value)) ? Number(value) : value, type: word };
}

/** The properties of an entity, without what the service writes beside them. */
export function cellsOfEntity(entity: JsonObject): Cells {
  const cells = new Map<string, Cell>();
  for (const [name, value] of Object.entries(entity)) {
    if (name.startsWith(OWN_MEMBER) || name.endsWith(TYPE_OF)) continue;
    const annotation = `${name}${TYPE_OF}`;
    cells.set(name, typed(value, Object.hasOwn(entity, annotation) ? entity[annotation] : undefined, name));
  }
  return cells;
}

/** A continuation header of the table service; one that is empty or the text null is none. */
export function continuation(headers: ReadonlyMap<string, string>, name: string): string | undefined {
  const value = headers.get(`x-ms-continuation-${name}`);
  return value === undefined || value === "" || value === "null" ? undefined : value;
}

/** Entities as they came, with the place the table goes on from. */
export async function askEntities(send: Send, asked: Omit<AzureRequest<"entities">, "row">, withinMs?: number) {
  const { headers, text } = await send({ row: "entities", ...asked }, withinMs);
  const partition = continuation(headers, "nextpartitionkey");
  const next: EntityPlace | undefined =
    partition === undefined ? undefined : { partition, row: continuation(headers, "nextrowkey") };
  return { items: listedObjects(text), next, bytes: text.length };
}
