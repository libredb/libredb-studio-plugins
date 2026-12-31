/** Made-up objects as Describe Global lists them and as they describe themselves, by the members the pages name. */
import type { Json } from "./fake-salesforce";

export const listed = (name: string, more: Json = {}): Json => ({
  name,
  label: `The ${name}`,
  labelPlural: `The ${name}s`,
  keyPrefix: "001",
  custom: name.endsWith("__c"),
  customSetting: false,
  deprecatedAndHidden: false,
  mruEnabled: false,
  queryable: true,
  createable: true,
  urls: { describe: `/services/data/v67.0/sobjects/${name}/describe` },
  ...more,
});

export const field = (name: string, type: string, more: Json = {}): Json => ({
  name,
  type,
  label: `The ${name}`,
  length: 0,
  precision: 0,
  scale: 0,
  nillable: true,
  calculated: false,
  referenceTo: [],
  picklistValues: [],
  updateable: true,
  ...more,
});

export const describing = (name: string, more: Json = {}): Json => ({
  ...listed(name),
  fields: [field("Id", "id", { nillable: false, length: 18 }), field("Name", "string", { length: 255 })],
  childRelationships: [],
  recordTypeInfos: [],
  supportedScopes: [{ label: "x", name: "everything" }],
  ...more,
});

/** `count` objects of one kind, by numbers of the same length so that their order is their number's. */
export const named = (count: number, end = ""): readonly string[] =>
  Array.from({ length: count }, (_, at) => `Made_${String(at).padStart(5, "0")}${end}`);

/** An org of the objects `names`, all of them described. */
export function orgOf(
  names: readonly string[],
  more: Json = {},
): { objects: readonly Json[]; describes: Record<string, Json> } {
  return {
    objects: names.map((name) => listed(name, more)),
    describes: Object.fromEntries(names.map((name) => [name, describing(name)])),
  };
}
