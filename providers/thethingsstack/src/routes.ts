/**
 * Every request the package can send: ten routes of The Things Stack's HTTP API, each a GET with its field masks fixed
 * here. This table is what makes the package read only. The client takes a route by its name (client.ts), so no other
 * method, path or mask can be sent, whatever the API key allows and whatever a user types.
 *
 * A field mask decides what the server answers, and asking for a parent asks for everything under it: `session` and
 * `mac_state` hold keys, so each member of them is named by itself and neither parent is.
 *
 * `server` says which host answers. The registries of applications, devices and gateways are on the Identity Server,
 * which a deployment may keep on a host of its own.
 */
import { readIdentifier } from "./identifiers";

export type RouteId =
  | "authInfo"
  | "applications"
  | "application"
  | "devices"
  | "device"
  | "networkDevice"
  | "applicationDevice"
  | "gateways"
  | "gateway"
  | "gatewayConnection";

/** The ids a route's path takes. */
export interface RouteIds {
  readonly application?: string | undefined;
  readonly device?: string | undefined;
  readonly gateway?: string | undefined;
}

/** One page of a list, counted from 1. */
export interface ListPage {
  readonly limit: number;
  readonly page: number;
  readonly order: string;
  /** Asks for the list's `treeMask`. */
  readonly tree?: boolean;
}

export interface Route {
  readonly server: "main" | "identity";
  /** The path after `/api/v3`; a segment in braces is an id. */
  readonly path: readonly string[];
  readonly mask: readonly string[];
  /**
   * For a list: what the tree shows of a record beside its id, so a page of 1,000 long records stays under `maxBytes`.
   * It is never empty, since the server reads no mask at all as every field.
   */
  readonly treeMask?: readonly string[];
  /**
   * For a list: the orders it takes, each also with a leading `-`, the first the default. The server takes some more,
   * such as `dev_eui` and `gateway_eui`, and answers those in the order of the ids without a word, so they are left out.
   */
  readonly orders?: readonly string[];
  readonly maxBytes: number;
}

/**
 * What a connection test asks the main host's Network Server for when the registries are on a host of their own. The
 * Things Stack answers any key it knows a refusal by name, or the device where one has these ids and the key may read
 * it. The client takes nothing else for an answer of The Things Stack.
 */
export const MAIN_HOST_TEST: RouteIds = Object.freeze({ application: "connection-test", device: "connection-test" });

/** The most rows the server answers on one page; it refuses a larger limit. */
export const SERVER_PAGE_LIMIT = 1_000;

const MIB = 1_048_576;
/** A page of 1,000 devices with long descriptions and ten long attributes each is about 4.5 MB. */
const LIST_BYTES = 8 * MIB;
const RECORD_BYTES = 2 * MIB;

const DEVICE_MASK = [
  "name",
  "description",
  "attributes",
  "version_ids",
  "locations",
  "last_seen_at",
  "activated_at",
  "network_server_address",
  "application_server_address",
];

const GATEWAY_MASK = [
  "name",
  "description",
  "attributes",
  "frequency_plan_ids",
  "gateway_server_address",
  "status_public",
  "location_public",
  "antennas",
  "version_ids",
];

const NETWORK_MASK = [
  "frequency_plan_id",
  "lorawan_version",
  "lorawan_phy_version",
  "supports_join",
  "supports_class_b",
  "supports_class_c",
  "battery_percentage",
  "power_state",
  "downlink_margin",
  "last_dev_status_received_at",
  "session.dev_addr",
  "session.last_f_cnt_up",
  "session.last_n_f_cnt_down",
  "session.started_at",
  "mac_state.device_class",
  "mac_state.current_parameters.adr_data_rate_index",
  "mac_state.current_parameters.adr_tx_power_index",
  "mac_state.current_parameters.adr_nb_trans",
  "mac_state.current_parameters.rx1_delay",
  "mac_state.current_parameters.rx2_data_rate_index",
  "mac_state.current_parameters.rx2_frequency",
  "mac_state.recent_uplinks",
];

function route(
  server: Route["server"],
  path: string,
  mask: readonly string[],
  list?: { readonly orders: readonly string[]; readonly treeMask: readonly string[] },
): Readonly<Route> {
  return Object.freeze({
    server,
    path: Object.freeze(path.split("/")),
    mask: Object.freeze([...mask]),
    maxBytes: list === undefined ? RECORD_BYTES : LIST_BYTES,
    ...(list && { orders: Object.freeze([...list.orders]), treeMask: Object.freeze([...list.treeMask]) }),
  });
}

export const THETHINGSSTACK_ROUTES: Readonly<Record<RouteId, Readonly<Route>>> = Object.freeze({
  authInfo: route("identity", "auth_info", []),
  applications: route("identity", "applications", ["name", "description"], {
    orders: ["application_id", "name", "created_at"],
    treeMask: ["name"],
  }),
  application: route("identity", "applications/{application}", ["name", "description"]),
  devices: route("identity", "applications/{application}/devices", DEVICE_MASK, {
    orders: ["device_id", "name", "created_at", "last_seen_at"],
    treeMask: ["last_seen_at", "activated_at"],
  }),
  device: route("identity", "applications/{application}/devices/{device}", DEVICE_MASK),
  networkDevice: route("main", "ns/applications/{application}/devices/{device}", NETWORK_MASK),
  applicationDevice: route("main", "as/applications/{application}/devices/{device}", [
    "formatters.up_formatter",
    "formatters.up_formatter_parameter",
  ]),
  gateways: route("identity", "gateways", GATEWAY_MASK, {
    orders: ["gateway_id", "name", "created_at"],
    treeMask: ["name"],
  }),
  gateway: route("identity", "gateways/{gateway}", GATEWAY_MASK),
  gatewayConnection: route("main", "gs/gateways/{gateway}/connection/stats", []),
});

/** Whether `order` is one of a list's own, with or without the leading `-` that turns it round. */
export function isListOrder(id: RouteId, order: string): boolean {
  const name = order.startsWith("-") ? order.slice(1) : order;
  return THETHINGSSTACK_ROUTES[id].orders?.includes(name) === true;
}

function isPage({ limit, page }: ListPage): boolean {
  return Number.isInteger(limit) && limit >= 1 && limit <= SERVER_PAGE_LIMIT && Number.isInteger(page) && page >= 1;
}

/** One path segment: a fixed word, or the id its braces name. */
function segment(part: string, ids: RouteIds): string {
  if (!part.startsWith("{")) return part;
  const id = ids[part.slice(1, -1) as keyof RouteIds];
  if (id === undefined || readIdentifier(id) !== id) throw new Error(`${part} is not a valid id.`);
  return id;
}

/**
 * The path and the query of one request. Its refusals are defects of the caller, which has checked what a user typed
 * before (request.ts, paths.ts); they are here so that no caller can build another request.
 */
export function requestTarget(
  id: RouteId,
  ids: RouteIds,
  list?: ListPage,
): { readonly pathname: string; readonly params: URLSearchParams } {
  const { path, mask, treeMask, orders } = THETHINGSSTACK_ROUTES[id];
  const params = new URLSearchParams();
  if (orders !== undefined || list !== undefined) {
    if (orders === undefined || list === undefined || !isPage(list)) throw new Error(`${id} takes no such page.`);
    if (!isListOrder(id, list.order)) throw new Error(`${id} takes no such order.`);
    params.set("limit", String(list.limit));
    params.set("page", String(list.page));
    params.set("order", list.order);
  }
  const fields = list?.tree === true && treeMask !== undefined ? treeMask : mask;
  if (fields.length > 0) params.set("field_mask", fields.join(","));
  return { pathname: `/api/v3/${path.map((part) => segment(part, ids)).join("/")}`, params };
}
