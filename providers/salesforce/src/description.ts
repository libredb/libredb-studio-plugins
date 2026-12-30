/**
 * One object's description cut to what is shown of it. As Salesforce sends it, it may take hundreds of kilobytes, most
 * of them about layouts and about what a program may change.
 */
import type { ColumnSchema, ForeignKeySchema } from "@libredb/provider-sdk/calls";
import { type Json, nameIn, objectsIn } from "./object-list";
import { notSalesforce } from "./refusals";

export interface Description {
  readonly columns: readonly ColumnSchema[];
  readonly foreignKeys: readonly ForeignKeySchema[];
  /** What a person who writes a query needs of the rest, as JSON. */
  readonly source: string;
}

const MAX_FIELDS = 5_000;
/** How many objects a reference names in its type. */
const NAMED_TARGETS = 3;
const WITH_LENGTH = new Set(["string", "textarea", "encryptedstring"]);
const WITH_SCALE = new Set(["currency", "double", "percent"]);

const targetsOf = ({ referenceTo }: Json): readonly string[] =>
  Array.isArray(referenceTo) ? referenceTo.filter((each) => typeof each === "string") : [];

function typeOf(field: Json): string {
  const { type, length, precision, scale, calculated } = field;
  if (typeof type !== "string") throw notSalesforce();
  const targets = targetsOf(field);
  const inBrackets = (() => {
    if (WITH_LENGTH.has(type) && typeof length === "number") return `(${length})`;
    if (WITH_SCALE.has(type) && typeof precision === "number" && typeof scale === "number") {
      return `(${precision},${scale})`;
    }
    if (type !== "reference" || targets.length === 0) return "";
    const more = targets.length > NAMED_TARGETS ? `, and ${targets.length - NAMED_TARGETS} more` : "";
    return `(${targets.slice(0, NAMED_TARGETS).join(", ")}${more})`;
  })();
  return `${type}${inBrackets}${calculated === true ? " formula" : ""}`;
}

/** The members of `from` that say something. */
const stated = (from: Json, names: readonly string[]): Json =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = from[name];
      const isEmpty = value === undefined || value === null || (Array.isArray(value) && value.length === 0);
      return isEmpty ? [] : [[name, value]];
    }),
  );

const each = (value: unknown, names: readonly string[]): readonly Json[] =>
  value === undefined || value === null ? [] : objectsIn(value).map((entry) => stated(entry, names));

export function descriptionOf(answer: Json): Description {
  const fields = objectsIn(answer.fields);
  if (fields.length > MAX_FIELDS) throw notSalesforce();
  const source = {
    ...stated(answer, ["name", "label", "labelPlural", "keyPrefix"]),
    // One without a name of its own cannot stand in a child query.
    childRelationships: each(answer.childRelationships, ["relationshipName", "childSObject", "field"]).filter(
      ({ relationshipName }) => relationshipName !== undefined,
    ),
    recordTypes: each(answer.recordTypeInfos, ["name", "developerName", "active"]),
    fields: fields.map((field) => ({
      ...stated(field, ["name", "label", "type", "inlineHelpText", "calculatedFormula", "relationshipName"]),
      ...stated(field, ["referenceTo"]),
      picklistValues: each(field.picklistValues, ["value", "label", "active"]),
    })),
  };
  return {
    columns: fields.map((field) => ({
      name: nameIn(field.name),
      type: typeOf(field),
      nullable: field.nillable === true,
      isPrimary: field.type === "id",
    })),
    foreignKeys: fields.flatMap((field) => {
      const [target, ...others] = targetsOf(field);
      // A reference to one of several objects names no single one.
      if (field.type !== "reference" || target === undefined || others.length > 0) return [];
      const name = { columnName: nameIn(field.name), referencedTable: target };
      return [{ ...name, referencedPath: [target], referencedColumn: "Id" }];
    }),
    source: JSON.stringify(source, (_key, value) => (Array.isArray(value) && value.length === 0 ? undefined : value)),
  };
}
