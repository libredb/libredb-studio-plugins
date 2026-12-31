/**
 * The objects of Describe Global, the one call that lists them all: which the tree shows and in which of its four
 * folders. An object the token's user may not see is not in the list.
 */
import { objectIn } from "./client";
import { SalesforceError } from "./errors";
import { notSalesforce } from "./refusals";

/** The kinds of the manifest, in its order. */
export const KINDS = ["standard", "custom", "setting", "related"] as const;
export type Kind = (typeof KINDS)[number];

export interface ListedObject {
  readonly name: string;
  readonly kind: Kind;
  /** Whether Salesforce keeps a list of the user's last used records of it, which it does for what people work with. */
  readonly isUsed: boolean;
}

export type Json = Readonly<Record<string, unknown>>;

const MAX_OBJECTS = 20_000;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,254}$/;

/** The objects of a list in an answer. */
export function objectsIn(value: unknown): readonly Json[] {
  if (!Array.isArray(value)) throw notSalesforce();
  if (!value.every((each) => typeof each === "object" && each !== null && !Array.isArray(each))) throw notSalesforce();
  return value as readonly Json[];
}

/** The API name an answer states. It goes into addresses and statements, so no other form is taken. */
export function nameIn(value: unknown): string {
  if (typeof value !== "string" || !NAME.test(value)) throw notSalesforce();
  return value;
}

function kindOf(name: string, { customSetting, associateEntityType }: Json): Kind {
  if (typeof associateEntityType === "string" && associateEntityType !== "") return "related";
  if (customSetting === true || name.endsWith("__mdt")) return "setting";
  return /__[cxb]$/.test(name) ? "custom" : "standard";
}

const byName = (left: ListedObject, right: ListedObject): number =>
  left.name < right.name ? -1 : Number(left.name > right.name);

/** The objects a query can read, by their names in code point order. */
export function listOf(text: string): readonly ListedObject[] {
  const entries = objectsIn(objectIn(text).sobjects);
  if (entries.length > MAX_OBJECTS) {
    throw new SalesforceError(
      "query",
      `This org lists more than ${MAX_OBJECTS.toLocaleString("en-US")} objects, more than the tree lists.`,
    );
  }
  return entries
    .filter(({ queryable, deprecatedAndHidden }) => queryable === true && deprecatedAndHidden !== true)
    .map((entry) => {
      const name = nameIn(entry.name);
      return { name, kind: kindOf(name, entry), isUsed: entry.mruEnabled === true };
    })
    .sort(byName);
}
