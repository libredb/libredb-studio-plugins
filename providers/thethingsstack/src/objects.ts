/**
 * The tree: an application is a container of its end devices, and the gateways, which belong to no application, stand
 * in one container of the package's own. What a key has comes from the server's answer about the key: an application's
 * or a gateway's key has that one entity, which its lists would not answer, and an organization's or a user's key has
 * what it can list.
 */
import type { Container, DatabaseObject, KindCount } from "@libredb/provider-sdk/calls";
import { ThethingsstackError } from "./errors";
import { readIdentifier } from "./identifiers";
import { type ServerList, type ServerRecord, readWindow } from "./paging";
import { type ContainerPath, GATEWAYS_CONTAINER, readContainerPath } from "./paths";
import { notTheThingsStack } from "./refusals";
import { listsApplications } from "./rights";
import { THETHINGSSTACK_ROUTES } from "./routes";
import type { Surface } from "./surface";

/** The most objects of one kind, and the most applications, the tree shows. */
export const TREE_LIMIT = 5_000;

type ObjectKind = ContainerPath["kind"];

type ListRoute = "applications" | "devices" | "gateways";

/** A list as the server pages it, its records whole; `application` is the devices' own. */
export function serverList(route: ListRoute, order: string, application?: string): ServerList {
  return { route, ids: { application }, member: route === "devices" ? "end_devices" : route, order };
}

/** A list by id, with no more of a record than the tree shows, which is also enough to count it. */
export function treeList(route: "applications" | "gateways"): ServerList;
export function treeList(route: "devices", application: string): ServerList;
export function treeList(route: ListRoute, application?: string): ServerList {
  return { ...serverList(route, THETHINGSSTACK_ROUTES[route].orders?.[0] as string, application), tree: true };
}

/** A record's id, in the form a path may hold. */
function idOf(record: ServerRecord, member: "application_id" | "device_id" | "gateway_id"): string {
  const id = (record.ids as ServerRecord | null | undefined)?.[member];
  if (typeof id !== "string" || readIdentifier(id) !== id) throw notTheThingsStack();
  return id;
}

export async function listContainers(surface: Surface): Promise<readonly Container[]> {
  const { entity } = surface.key;
  const applications = async (): Promise<readonly string[]> => {
    if (entity.kind === "application") return [entity.id];
    if (!listsApplications(surface.key)) return [];
    const { records } = await readWindow(surface, treeList("applications"), 0, TREE_LIMIT);
    return records.map((record) => idOf(record, "application_id"));
  };
  const containers: Container[] = (await applications()).map((id) => ({
    path: [id],
    name: id,
    level: 0,
    kinds: ["device"],
  }));
  if (entity.kind !== "application") {
    containers.push({ path: [GATEWAYS_CONTAINER], name: GATEWAYS_CONTAINER, level: 0, kinds: ["gateway"] });
  }
  return containers;
}

function listOf(container: ContainerPath): ServerList {
  return container.kind === "gateway" ? treeList("gateways") : treeList("devices", container.application);
}

async function countOf(surface: Surface, container: ContainerPath): Promise<KindCount> {
  if (container.kind === "gateway" && surface.key.entity.kind === "gateway") return { count: 1 };
  try {
    const { total } = await readWindow(surface, listOf(container), 0, 1);
    if (total === null) return { unavailable: "The server did not state a total." };
    if (total <= TREE_LIMIT) return { count: total };
    const shown = TREE_LIMIT.toLocaleString("en-US");
    return {
      count: TREE_LIMIT,
      sampledFrom: `the first ${shown} of ${total.toLocaleString("en-US")}; the others are read with a read request`,
    };
  } catch (error) {
    // One container the key may not read leaves the others of the tree readable.
    if (error instanceof ThethingsstackError && error.kind === "permission") return { unavailable: error.message };
    throw error;
  }
}

export async function countObjects(
  surface: Surface,
  path: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const container = readContainerPath(path);
  return { [container.kind]: await countOf(surface, container) };
}

export async function listObjects(
  surface: Surface,
  path: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const container = readContainerPath(path);
  if (kind !== container.kind) return [];
  const { entity } = surface.key;
  const gateway = (id: string): DatabaseObject => ({ path: [GATEWAYS_CONTAINER, id], name: id, kind });
  if (container.kind === "gateway" && entity.kind === "gateway") return [gateway(entity.id)];
  const { records } = await readWindow(surface, listOf(container), 0, TREE_LIMIT);
  if (container.kind === "gateway") return records.map((record) => gateway(idOf(record, "gateway_id")));
  return records.map((record) => {
    const id = idOf(record, "device_id");
    // The Identity Server can know of an activation before it knows the time of the uplink that brought it.
    const heard = record.last_seen_at !== undefined || record.activated_at !== undefined;
    return {
      path: [container.application, id],
      name: id,
      kind,
      ...(heard ? {} : { status: "never seen" }),
    };
  });
}
