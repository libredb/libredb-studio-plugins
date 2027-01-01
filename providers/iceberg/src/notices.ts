/** What a result is told with. */
import { isAllowed, type PropertiesOf, WITHHELD } from "./allowed";

export const CUT = "Values were cut at 262,144 characters.";
export const OLDER_GONE =
  "Older snapshots are not in this table's metadata: they have expired, or the catalog keeps the history itself, as Nessie does in its commits.";
export const NO_SNAPSHOT = "This table has no snapshot: nothing was written to it yet.";
export const NO_REFS = "This table has no branch and no tag.";
export const FIRST_NAMES = "The first 10,000 names are shown.";
export const NOTHING_HERE = "This namespace has no table, no view and no namespace below it that this sign-in may see.";
export const NO_NAMESPACE = "The catalog shows no namespace to this sign-in.";
export const NO_VIEWS = "This catalog does not list views.";
export const NO_PROPERTIES = "It has no properties.";
export const PROPERTIES_UNSTATED = "This catalog states no properties of a namespace.";
const LOCATION_WITHHELD =
  "An address is withheld where it holds a query, a fragment or a password, which may be a credential.";

/** What is told of `count` names that have no spelling here. */
export function unshown(count: number): readonly string[] {
  if (count === 0) return [];
  return [count === 1 ? "1 more has a name Studio cannot show." : `${count} more have names Studio cannot show.`];
}

/**
 * What is told of `properties` whose values are not shown, each because of its name or because of an address in it. An
 * entry is a name and a value as they are shown.
 */
export function withheldOf(
  of: PropertiesOf,
  entries: Iterable<readonly [name: string, value: string]>,
): readonly string[] {
  let byName = 0;
  let byAddress = 0;
  for (const [name, value] of entries) {
    if (value !== WITHHELD) continue;
    if (isAllowed(of, name)) byAddress += 1;
    else byName += 1;
  }
  const notices = byAddress === 0 ? [] : [LOCATION_WITHHELD];
  if (byName === 0) return notices;
  const counted =
    byName === 1
      ? "The value of 1 property is withheld, because its name is not among those Iceberg documents, and it may be a credential."
      : `The values of ${byName} properties are withheld, because their names are not among those Iceberg documents, and they may be credentials.`;
  return [counted, ...notices];
}

/** What is told where one of `locations` is not shown. */
export const withheldLocations = (locations: readonly unknown[]): readonly string[] =>
  locations.includes(WITHHELD) ? [LOCATION_WITHHELD] : [];
