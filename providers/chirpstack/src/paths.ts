/**
 * The tree's paths, read in one place: every segment is an identifier in the form ChirpStack answers it, never a name,
 * since two tenants, applications or devices may share one.
 *
 *     [tenant]                              a tenant
 *     [tenant, application]                 an application
 *     [tenant, <16 hex>]                    a gateway
 *     [tenant, <uuid>]                      a device profile
 *     [tenant, application, <16 hex>]       a device
 *     [tenant, application, <uuid>]         a multicast group
 *
 * So an object's path alone tells its kind, which is what the editor's request functions are given.
 */
import { readEui, readUuid } from "./identifiers";
import { ChirpstackFailure } from "./errors";

/** The object kinds of a tenant and of an application, as the manifest's object model declares them. */
export const TENANT_KINDS = ["gateway", "device_profile"] as const;
export const APPLICATION_KINDS = ["device", "multicast_group"] as const;

export type ObjectKind = (typeof TENANT_KINDS)[number] | (typeof APPLICATION_KINDS)[number];

/** A tenant, or an application of one. */
export interface ContainerPlace {
  readonly tenant: string;
  readonly application?: string;
}

/** One object: its kind, the containers it is in and its own identifier. */
export interface ObjectPlace extends ContainerPlace {
  readonly kind: ObjectKind;
  readonly id: string;
}

/** @throws {ChirpstackFailure} When the path names no container of this tree. */
export function readContainerPath(path: readonly string[]): ContainerPlace {
  const [tenant, application] = path.map(readUuid);
  if (path.length === 1 && tenant !== undefined) return { tenant };
  if (path.length === 2 && tenant !== undefined && application !== undefined) return { tenant, application };
  throw new ChirpstackFailure("query", "This path names no ChirpStack tenant or application; nothing was sent.");
}

/** The object a path names, or undefined for a path of any other form. */
export function readObjectPath(path: readonly string[]): ObjectPlace | undefined {
  const last = path.at(-1);
  const eui = readEui(last);
  const id = eui ?? readUuid(last);
  const [tenant, application] = path.slice(0, -1).map(readUuid);
  if (id === undefined || tenant === undefined) return undefined;
  if (path.length === 2) return { kind: eui === undefined ? "device_profile" : "gateway", tenant, id };
  if (path.length !== 3 || application === undefined) return undefined;
  return { kind: eui === undefined ? "multicast_group" : "device", tenant, application, id };
}
