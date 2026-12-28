/**
 * The tree: tenants, their applications, and the gateways, device profiles, devices and multicast groups in them.
 *
 * ChirpStack answers a total with every list and no row for `limit` 0, so a count reads no row. A listing reads pages
 * of 1,000 up to 5,000 objects of a kind. Past that its count says so; a container listing has no place to say it, so
 * more than 5,000 containers are refused with the way on.
 */
import type { Container, DatabaseObject, KindCount } from "@libredb/provider-sdk/calls";
import { ChirpstackFailure } from "./errors";
import type { UnaryAnswers } from "./messages";
import { APPLICATION_KINDS, type ContainerPlace, type ObjectKind, readContainerPath, TENANT_KINDS } from "./paths";
import type { Reads } from "./reads";

const PAGE_ROWS = 1_000;
const LISTED_ROWS = 5_000;

type ListMethod = Extract<keyof UnaryAnswers, `${string}.List`>;
type Item<Method extends ListMethod> = UnaryAnswers[Method]["result"][number];

const figure = (count: number) => count.toLocaleString("en-US");

/** Reads a list to its end or to `most` rows. An empty page ends it: the list may shrink while it is read. */
export async function listRows<Method extends ListMethod>(
  reads: Reads,
  method: Method,
  request: object,
  most = LISTED_ROWS,
): Promise<Item<Method>[]> {
  const rows: Item<Method>[] = [];
  let total = most;
  while (rows.length < Math.min(total, most)) {
    const limit = Math.min(PAGE_ROWS, most - rows.length);
    const page = await reads.call(method, { ...request, limit, offset: rows.length });
    if (page.result.length === 0) break;
    // A server that ignores the limit is cut to it.
    rows.push(...(page.result as Item<Method>[]).slice(0, limit));
    total = page.total_count;
  }
  return rows;
}

async function total(reads: Reads, method: ListMethod, request: object): Promise<number> {
  return (await reads.call(method, { ...request, limit: 0 })).total_count;
}

/** One level of containers, refused past the bound: the tree has no place to say that some are missing. */
async function containerRows<Method extends "TenantService.List" | "ApplicationService.List">(
  reads: Reads,
  method: Method,
  request: object,
  words: { readonly plural: string; readonly advice: string },
): Promise<Item<Method>[]> {
  const count = await total(reads, method, request);
  if (count > LISTED_ROWS)
    throw new ChirpstackFailure(
      "query",
      `There are ${figure(count)} ${words.plural}, more than the ${figure(LISTED_ROWS)} the tree lists. ${words.advice}`,
    );
  return listRows(reads, method, request);
}

/** The tenants, or the applications of the one `parent` names. `tenant` is the one the connection names. */
export async function listContainers(
  reads: Reads,
  tenant: string | undefined,
  parent: readonly string[] | undefined,
): Promise<Container[]> {
  if (parent === undefined) {
    const tenants =
      tenant === undefined
        ? await containerRows(
            reads,
            "TenantService.List",
            {},
            {
              plural: "tenants",
              advice: "Set Tenant ID in the connection to browse one, or read them with a list request in the editor.",
            },
          )
        : [(await reads.call("TenantService.Get", { id: tenant })).tenant ?? { id: tenant, name: tenant }];
    return tenants.map(({ id, name }) => ({ path: [id], name: reads.label(name), level: 0, kinds: TENANT_KINDS }));
  }
  const place = readContainerPath(parent);
  if (place.application !== undefined) return [];
  const applications = await containerRows(
    reads,
    "ApplicationService.List",
    { tenant_id: place.tenant },
    { plural: "applications", advice: "Read them with a list request in the editor." },
  );
  return applications.map(({ id, name }) => ({
    path: [place.tenant, id],
    name: reads.label(name),
    level: 1,
    kinds: APPLICATION_KINDS,
  }));
}

/** The lists that hold one kind of a container, in the order the tree shows them. */
interface Folder {
  readonly method: ListMethod;
  readonly requests: readonly object[];
  object(item: never, request: object): Omit<DatabaseObject, "kind" | "path"> & { readonly id: string };
}

/**
 * A status is a state a reader should act on, which Studio draws as a warning, so an object in order has none: the
 * last-seen time is in the list reads and the source.
 */
const NEVER_SEEN = { status: "never seen" };
const GATEWAY_STATUS: Readonly<Record<string, { readonly status: string }>> = {
  NEVER_SEEN,
  OFFLINE: { status: "offline" },
};
const folder = <Method extends ListMethod>(
  method: Method,
  requests: readonly object[],
  object: (item: Item<Method>, request: object) => ReturnType<Folder["object"]>,
): Folder => ({ method, requests, object });

function foldersOf({ tenant, application }: ContainerPlace): Readonly<Partial<Record<ObjectKind, Folder>>> {
  if (application !== undefined)
    return {
      device: folder("DeviceService.List", [{ application_id: application }], (device) => ({
        id: device.dev_eui,
        name: device.name,
        ...(device.last_seen_at === null && NEVER_SEEN),
      })),
      multicast_group: folder("MulticastGroupService.List", [{ application_id: application }], (group) => ({
        id: group.id,
        name: group.name,
      })),
    };
  // A profile's list entry does not say whether the server shares it, so each of the two is asked for by itself.
  const shared = { global_only: true };
  return {
    gateway: folder("GatewayService.List", [{ tenant_id: tenant }], (gateway) => ({
      id: gateway.gateway_id,
      name: gateway.name,
      ...GATEWAY_STATUS[gateway.state],
    })),
    device_profile: folder(
      "DeviceProfileService.List",
      [{ tenant_id: tenant, tenant_only: true }, shared],
      (profile, request) => ({ id: profile.id, name: request === shared ? `${profile.name} (shared)` : profile.name }),
    ),
  };
}

/** The number of objects of each kind a container holds. */
export async function countObjects(reads: Reads, path: readonly string[]): Promise<Record<string, KindCount>> {
  const counts: Record<string, KindCount> = {};
  for (const [kind, { method, requests }] of Object.entries(foldersOf(readContainerPath(path)))) {
    let count = 0;
    for (const request of requests) count += await total(reads, method, request);
    counts[kind] =
      count <= LISTED_ROWS
        ? { count }
        : {
            count: LISTED_ROWS,
            sampledFrom: `the first ${figure(LISTED_ROWS)} of ${figure(count)}; a list request in the editor reads the rest`,
          };
  }
  return counts;
}

/** The objects of one kind in a container, at most 5,000. */
export async function listObjects(reads: Reads, path: readonly string[], kind: string): Promise<DatabaseObject[]> {
  const folders = foldersOf(readContainerPath(path));
  const held = Object.hasOwn(folders, kind) ? folders[kind as ObjectKind] : undefined;
  if (held === undefined)
    throw new ChirpstackFailure("query", `This part of the tree holds no "${kind}"; nothing was sent.`);
  const objects: DatabaseObject[] = [];
  for (const request of held.requests) {
    const items = await listRows(reads, held.method, request, LISTED_ROWS - objects.length);
    for (const item of items) {
      const { id, name, ...shown } = held.object(item as never, request);
      objects.push({ path: [...path, id], name: reads.label(name), ...shown, kind });
    }
  }
  return objects;
}
