/**
 * What an answer to a query holds, and the fields of one of its records. A record names its object and its address
 * under `attributes`, which is dropped at every level. A parent's fields stand under its name (`Owner.Name`), a child
 * query is a list of its records, and an address or a location is a document.
 */
import { compactRecord } from "@libredb/provider-sdk/values";
import { requireReadable } from "./answer";
import { SalesforceError } from "./errors";
import { itemsOf, type Members, membersOf, scalarOf } from "./json-text";
import { notSalesforce } from "./refusals";

/** One answer to `query` or `more`, its records as the texts Salesforce sent. */
export interface Batch {
  readonly records: readonly string[];
  readonly totalSize: number;
  readonly done: boolean;
  readonly nextRecordsUrl: unknown;
}

/** One field of a record, with a parent's fields among its own. */
export interface Field {
  /** Its name with those of the parents in front, as Salesforce spells them. */
  readonly path: string;
  /** Its value as it was sent; of a child query the list of its records alone. */
  readonly text: string;
  readonly kind: "scalar" | "document" | "children";
}

/** How many parents a path of SOQL goes up. */
const MAX_PARENTS = 5;

/** Does `read`, whose text may be no JSON. */
export function asSalesforce<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof SyntaxError) throw notSalesforce();
    throw error;
  }
}

export function batchOf(text: string): Batch {
  requireReadable(text);
  return asSalesforce(() => {
    let records: readonly string[] | undefined;
    const said: Record<string, unknown> = Object.create(null);
    for (const { key, from, to } of membersOf(text, 0)) {
      const first = text[from];
      if (key !== "records") said[key] = first === "{" || first === "[" ? undefined : scalarOf(text.slice(from, to));
      else if (first === "[") records = Array.from(itemsOf(text, from), (item) => text.slice(item.from, item.to));
      else if (text.slice(from, to) === "null") records = [];
    }
    const { totalSize, done, nextRecordsUrl } = said;
    if (records === undefined || typeof done !== "boolean") throw notSalesforce();
    if (typeof totalSize !== "number" || !Number.isSafeInteger(totalSize) || totalSize < 0) throw notSalesforce();
    return { records, totalSize, done, nextRecordsUrl };
  });
}

/** An object inside of a cell: without the note of what it is and where it stands, and of a child query its records. */
export function documentOf(members: Members): unknown {
  const kept = members.filter(([key, value]) => key !== "attributes" || typeof value !== "object" || value === null);
  const records = members.find(([key]) => key === "records");
  // What has that note is a record, whatever its fields are called.
  if (records !== undefined && kept.length === members.length && members.some(([key]) => key === "done")) {
    return records[1];
  }
  return compactRecord(kept);
}

/** Adds the fields of the record or parent that opens at `from` to `fields`. */
function collect(text: string, from: number, prefix: string, parents: number, fields: Field[]): void {
  for (const { key, from: start, to } of membersOf(text, from)) {
    const path = `${prefix}${key}`;
    if (text[start] !== "{") {
      fields.push({ path, text: text.slice(start, to), kind: text[start] === "[" ? "document" : "scalar" });
      continue;
    }
    if (key === "attributes") continue;
    const members = new Map(Array.from(membersOf(text, start), (member) => [member.key, member]));
    const records = members.get("records");
    const done = members.get("done");
    if (members.has("attributes") && parents < MAX_PARENTS) collect(text, start, `${path}.`, parents + 1, fields);
    else if (records !== undefined && done !== undefined) {
      const sent = text.slice(records.from, records.to);
      fields.push({ path, text: sent, kind: sent === "null" ? "scalar" : "children" });
    } else fields.push({ path, text: text.slice(start, to), kind: "document" });
  }
}

/** A list of child records that ends before its last one says so, at whatever level. A text's own quotes are escaped. */
const CUT = /"done"\s*:\s*false/;
/** What an alias called `done` never stands beside, since a query with aliases of its own has no child query. */
const CHILDREN = /"records"\s*:\s*\[/;
export const isCutShort = (record: string): boolean => CUT.test(record) && CHILDREN.test(record);

/** The fields of one record, in the order they were sent. */
export function fieldsOf(record: string): readonly Field[] {
  return asSalesforce(() => {
    const fields: Field[] = [];
    collect(record, 0, "", 0, fields);
    return fields;
  });
}

/** The most columns of a result, many times the fields an object may have. */
export const MAX_COLUMNS = 5_000;
export const TOO_MANY_COLUMNS = new SalesforceError(
  "byte-budget-refusal",
  `This result has more than ${MAX_COLUMNS.toLocaleString("en-US")} columns. Select fewer fields.`,
);
