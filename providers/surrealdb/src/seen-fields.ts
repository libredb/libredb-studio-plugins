/**
 * The fields the first records of a table have, for a table whose fields need not be defined. Reading a record runs what
 * its computed fields and its permissions call, so no record is read where the gate would not pass one of those texts.
 */
import type { ColumnSchema } from "@libredb/provider-sdk/calls";
import { memberOf, textOf } from "./ask";
import { SurrealdbError } from "./errors";
import { refusalOf } from "./gate";
import type { Send } from "./grpc-client";
import { lex } from "./lex";
import { quotedName, type Scope } from "./names";
import { membersOf, typeOf } from "./values";

const MAX_RECORDS = 100;
const MAX_NAMES = 1_000;
const PART = { mib: 4, timeoutMs: 5_000 } as const;

/** Whether permissions are asked of the one who reads: a user of the root level passes them all. */
export interface FieldReader {
  readonly asksPermissions: boolean;
}

/** Whether `text`, which the server runs for each record it reads, is a read this package knows. */
const reads = (text: unknown): boolean => typeof text !== "string" || refusalOf(text, lex(text)) === undefined;

function selectOf(entry: unknown): unknown {
  return memberOf(memberOf(entry, "permissions"), "select");
}

/** Adds what one record has to `seen`: the kinds of value each member had. */
function note(seen: Map<string, Set<string>>, members: ReturnType<typeof membersOf>): void {
  for (const [name, value] of members) {
    let kinds = seen.get(name);
    if (kinds === undefined) {
      if (seen.size >= MAX_NAMES) continue;
      kinds = new Set();
      seen.set(name, kinds);
    }
    const type = typeOf(value);
    if (type !== undefined) kinds.add(type);
  }
}

export async function seenFields(
  send: Send,
  {
    scope,
    name,
    table,
    fields,
    reader,
  }: {
    readonly scope: Scope;
    readonly name: string;
    /** The table, as the server's INFO answers it. */
    readonly table: unknown;
    /** The defined fields, as the server's INFO answers them. */
    readonly fields: readonly unknown[];
    readonly reader: FieldReader;
  },
): Promise<readonly ColumnSchema[]> {
  const open = fields.every(
    (field) => reads(textOf(field, "computed")) && (!reader.asksPermissions || reads(selectOf(field))),
  );
  if (!open) return [];
  if (memberOf(table, "schemafull") === true && memberOf(table, "view") === undefined) return [];
  if (reader.asksPermissions && !reads(selectOf(table))) return [];
  try {
    const { results } = await send({ text: `SELECT * FROM ${quotedName(name)} LIMIT ${MAX_RECORDS}`, scope }, PART);
    const [records] = results;
    if (records === undefined || "error" in records) return [];
    const seen = new Map<string, Set<string>>();
    for (const { value, object } of records.values) if (value === "object") note(seen, membersOf(object ?? {}));
    return [...seen].map(([member, kinds]) => ({
      name: member,
      type: [...kinds].join(" | ") || "any",
      nullable: true,
      isPrimary: false,
      provenance: "sampled",
    }));
  } catch (error) {
    // The defined fields are an answer without these.
    if (error instanceof SurrealdbError) return [];
    throw error;
  }
}
