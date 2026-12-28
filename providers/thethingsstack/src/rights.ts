/**
 * The rights of an API key this package has a use for, and those the tree needs, by whose key it is. The names are
 * The Things Stack's own; the server lists a key's rights with those another right implies.
 */
import type { AuthInfo, EntityKind } from "./auth-info";

const APPLICATION = ["RIGHT_APPLICATION_INFO", "RIGHT_APPLICATION_DEVICES_READ"];
const GATEWAY = ["RIGHT_GATEWAY_INFO", "RIGHT_GATEWAY_STATUS_READ"];

/** What the tree and the reads ask of a key. */
const NEEDED: Readonly<Record<EntityKind, readonly string[]>> = {
  application: APPLICATION,
  gateway: GATEWAY,
  organization: [
    "RIGHT_ORGANIZATION_APPLICATIONS_LIST",
    "RIGHT_ORGANIZATION_GATEWAYS_LIST",
    ...APPLICATION,
    ...GATEWAY,
  ],
  user: ["RIGHT_USER_APPLICATIONS_LIST", "RIGHT_USER_GATEWAYS_LIST", ...APPLICATION, ...GATEWAY],
};

/** Rights that only read and hold no key, so a key that has them is no wider than it should be. */
const READING: ReadonlySet<string> = new Set([
  ...NEEDED.organization,
  ...NEEDED.user,
  "RIGHT_GATEWAY_LOCATION_READ",
  "RIGHT_ORGANIZATION_INFO",
  "RIGHT_USER_INFO",
  "RIGHT_USER_ORGANIZATIONS_LIST",
]);

/** Whether the key may list applications; an application's own key has no list to read. */
export function listsApplications({ entity, rights }: AuthInfo): boolean {
  if (entity.kind === "organization") return rights.has("RIGHT_ORGANIZATION_APPLICATIONS_LIST");
  return entity.kind === "user" && rights.has("RIGHT_USER_APPLICATIONS_LIST");
}

/** The rights the tree needs and the key lacks. */
export function missingRights({ entity, rights }: AuthInfo): readonly string[] {
  return NEEDED[entity.kind].filter((right) => !rights.has(right));
}

/** The key's rights past reading, one a later release adds included. */
export function wideRights({ rights }: AuthInfo): readonly string[] {
  return [...rights].filter((right) => !READING.has(right)).sort();
}
