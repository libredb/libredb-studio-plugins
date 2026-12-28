/**
 * Whose an API key is and what it may do, from the answer to `GET /auth_info`. The rights stand beside the key's own
 * record, under a name the drop of key material takes out (secrets.ts), so the client hands this module the parsed
 * answer first, and only what is named here leaves it.
 */
import { readIdentifier } from "./identifiers";

export type EntityKind = "application" | "gateway" | "organization" | "user";

export interface AuthInfo {
  readonly entity: { readonly kind: EntityKind; readonly id: string };
  /** The key's rights, those another right implies included: the server lists them all. */
  readonly rights: ReadonlySet<string>;
  readonly isAdmin: boolean;
}

const ENTITY_KINDS: readonly EntityKind[] = ["application", "gateway", "organization", "user"];
const RIGHT = /^RIGHT_[A-Z_]{1,80}$/;

/** A value as a record of its members, empty for anything that is no object. */
function members(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** The names of rights a list holds; whatever has no right's form is left out, since the names are shown. */
export function rightNames(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((right) => typeof right === "string" && RIGHT.test(right)) : [];
}

function entityOf(ids: unknown): AuthInfo["entity"] | undefined {
  for (const kind of ENTITY_KINDS) {
    const id = members(members(ids)[`${kind}_ids`])[`${kind}_id`];
    if (typeof id !== "string" || id === "") continue;
    // An application's and a gateway's id go into request paths; the other two are only compared.
    if ((kind === "application" || kind === "gateway") && readIdentifier(id) !== id) return undefined;
    return { kind, id };
  }
  return undefined;
}

/** The key's owner and rights, or undefined for an answer that names no owner of an API key. */
export function readAuthInfo(answer: unknown): AuthInfo | undefined {
  const { api_key: record, is_admin: isAdmin } = members(answer);
  const { api_key: key, entity_ids: ids } = members(record);
  const entity = entityOf(ids);
  if (entity === undefined) return undefined;
  return { entity, rights: new Set(rightNames(members(key).rights)), isAdmin: isAdmin === true };
}
