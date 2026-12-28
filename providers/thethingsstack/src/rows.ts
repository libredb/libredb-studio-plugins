/**
 * The columns of each read, and a server's record as one row of them.
 *
 * The server writes no member that holds a zero: a frame counter of 0, a latitude on the equator, class A and `false`
 * are all absent. So an absent member is its zero where the record around it is present, and null where that record is
 * not, or where the server itself tells an absent value from a zero.
 *
 * Counters of 64 bits come as text and stay text, so no digit is lost. An uplink's payload is still encrypted; its
 * length is shown and its bytes are not.
 */
import type { ServerRecord } from "./paging";

/** The columns of a result in order, each with how it is read from its source. */
export type Columns<Source> = Readonly<Record<string, (source: Source) => unknown>>;

export function toRow<Source>(columns: Columns<Source>, source: Source): readonly unknown[] {
  return Object.values(columns).map((read) => read(source) ?? null);
}

/** The value under a dotted path, undefined where a step is missing. */
function at(record: unknown, path: string): unknown {
  let value = record;
  for (const member of path.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, member)) return undefined;
    value = (value as ServerRecord)[member];
  }
  return value;
}

/** The value under `path`, or `zero` where only it is absent and the record at `within` is there. */
function within(record: unknown, parent: string, member: string, zero: unknown): unknown {
  const holder = at(record, parent);
  return holder === undefined ? undefined : (at(holder, member) ?? zero);
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A list or an object as one cell of JSON. */
function json(value: unknown): string | undefined {
  return value === undefined ? undefined : JSON.stringify(value);
}

const plain =
  (path: string) =>
  (record: ServerRecord): unknown =>
    at(record, path);

const CREATED = { created_at: plain("created_at"), updated_at: plain("updated_at") };
const VERSIONS = {
  brand_id: plain("version_ids.brand_id"),
  model_id: plain("version_ids.model_id"),
  hardware_version: plain("version_ids.hardware_version"),
  firmware_version: plain("version_ids.firmware_version"),
};

export const APPLICATION_COLUMNS: Columns<ServerRecord> = {
  application_id: plain("ids.application_id"),
  name: plain("name"),
  description: plain("description"),
  ...CREATED,
};

export const DEVICE_COLUMNS: Columns<ServerRecord> = {
  device_id: plain("ids.device_id"),
  name: plain("name"),
  description: plain("description"),
  dev_eui: plain("ids.dev_eui"),
  join_eui: plain("ids.join_eui"),
  last_seen_at: plain("last_seen_at"),
  activated_at: plain("activated_at"),
  ...VERSIONS,
  band_id: plain("version_ids.band_id"),
  latitude: (device) => within(device, "locations.user", "latitude", 0),
  longitude: (device) => within(device, "locations.user", "longitude", 0),
  altitude: (device) => within(device, "locations.user", "altitude", 0),
  location_source: plain("locations.user.source"),
  attributes: (device) => json(device.attributes),
  network_server_address: plain("network_server_address"),
  application_server_address: plain("application_server_address"),
  ...CREATED,
};

/** The first antenna, whose position is the gateway's. */
const antenna = (gateway: ServerRecord) => list(gateway.antennas)[0];

export const GATEWAY_COLUMNS: Columns<ServerRecord> = {
  gateway_id: plain("ids.gateway_id"),
  name: plain("name"),
  description: plain("description"),
  gateway_eui: plain("ids.eui"),
  frequency_plan_ids: (gateway) => json(gateway.frequency_plan_ids),
  gateway_server_address: plain("gateway_server_address"),
  status_public: (gateway) => gateway.status_public ?? false,
  location_public: (gateway) => gateway.location_public ?? false,
  latitude: (gateway) => within(antenna(gateway), "location", "latitude", 0),
  longitude: (gateway) => within(antenna(gateway), "location", "longitude", 0),
  altitude: (gateway) => within(antenna(gateway), "location", "altitude", 0),
  antennas: (gateway) => list(gateway.antennas).length,
  ...VERSIONS,
  attributes: (gateway) => json(gateway.attributes),
  ...CREATED,
};

/** One device as its three servers hold it; a server that does not know the device has no record. */
export interface DeviceDetail {
  readonly registry: ServerRecord;
  readonly network: ServerRecord | undefined;
  readonly application: ServerRecord | undefined;
}

type Read<Source> = (source: Source) => unknown;

const network =
  (path: string): Read<DeviceDetail> =>
  (device) =>
    at(device.network, path);
const supports =
  (member: string): Read<DeviceDetail> =>
  ({ network: state }) =>
    state === undefined ? undefined : (state[member] ?? false);
const session =
  (member: string): Read<DeviceDetail> =>
  (device) =>
    within(device.network, "session", member, 0);
const parameter =
  (member: string): Read<DeviceDetail> =>
  (device) =>
    within(device.network, "mac_state.current_parameters", member, 0);
/** A figure of the device's last status message, which is unknown until it sent one. */
const status =
  (member: string, zero: unknown): Read<DeviceDetail> =>
  ({ network: state }) =>
    state?.last_dev_status_received_at === undefined ? undefined : (state[member] ?? zero);

function frequency(device: DeviceDetail): number | undefined {
  const text = at(device.network, "mac_state.current_parameters.rx2_frequency");
  return typeof text === "string" ? Number(text) : undefined;
}

export const DEVICE_DETAIL_COLUMNS: Columns<DeviceDetail> = {
  ...Object.fromEntries(
    Object.entries(DEVICE_COLUMNS).map(([name, read]) => [name, ({ registry }: DeviceDetail) => read(registry)]),
  ),
  network_state: (device) => (device.network === undefined ? "not registered" : "registered"),
  dev_addr: network("session.dev_addr"),
  device_class: (device) => within(device.network, "mac_state", "device_class", "CLASS_A"),
  frequency_plan_id: network("frequency_plan_id"),
  lorawan_version: network("lorawan_version"),
  lorawan_phy_version: network("lorawan_phy_version"),
  supports_join: supports("supports_join"),
  supports_class_b: supports("supports_class_b"),
  supports_class_c: supports("supports_class_c"),
  session_started_at: network("session.started_at"),
  last_f_cnt_up: session("last_f_cnt_up"),
  last_n_f_cnt_down: session("last_n_f_cnt_down"),
  adr_data_rate_index: parameter("adr_data_rate_index"),
  adr_tx_power_index: parameter("adr_tx_power_index"),
  adr_nb_trans: parameter("adr_nb_trans"),
  rx1_delay: parameter("rx1_delay"),
  rx2_data_rate_index: parameter("rx2_data_rate_index"),
  rx2_frequency_hz: frequency,
  // The server calls it a percentage and sends a share of one.
  battery_fraction: network("battery_percentage"),
  power_state: status("power_state", "POWER_UNKNOWN"),
  downlink_margin: status("downlink_margin", 0),
  last_dev_status_received_at: network("last_dev_status_received_at"),
  recent_uplinks: ({ network: state }) =>
    state === undefined ? undefined : list(at(state, "mac_state.recent_uplinks")).length,
  formatter: ({ application }) =>
    application === undefined ? undefined : (at(application, "formatters.up_formatter") ?? "FORMATTER_NONE"),
};

/** One gateway with its connection, or without one. */
export interface GatewayDetail {
  readonly registry: ServerRecord;
  readonly connection: ServerRecord | undefined;
}

/**
 * Whether a gateway's connection statistics are those of a connection it has. A server with a cache service keeps the
 * statistics of an ended connection for two days by default, and answers them with the time it ended.
 */
export function isConnected(statistics: ServerRecord): boolean {
  return statistics.disconnected_at === undefined;
}

const connection =
  (path: string): Read<GatewayDetail> =>
  (gateway) =>
    at(gateway.connection, path);
/** A 0 is left out by the server, but so is what it had not stored yet when the connection ended. */
const counter =
  (member: string): Read<GatewayDetail> =>
  ({ connection: state }) =>
    state?.[member] ?? (state !== undefined && isConnected(state) ? "0" : undefined);

export const GATEWAY_DETAIL_COLUMNS: Columns<GatewayDetail> = {
  ...Object.fromEntries(
    Object.entries(GATEWAY_COLUMNS).map(([name, read]) => [name, ({ registry }: GatewayDetail) => read(registry)]),
  ),
  connection_state: (gateway) =>
    gateway.connection !== undefined && isConnected(gateway.connection) ? "connected" : "not connected",
  connected_at: connection("connected_at"),
  disconnected_at: connection("disconnected_at"),
  protocol: connection("protocol"),
  remote_ip: connection("gateway_remote_address.ip"),
  last_status_received_at: connection("last_status_received_at"),
  last_uplink_received_at: connection("last_uplink_received_at"),
  uplink_count: counter("uplink_count"),
  last_downlink_received_at: connection("last_downlink_received_at"),
  downlink_count: counter("downlink_count"),
  last_tx_acknowledgment_received_at: connection("last_tx_acknowledgment_received_at"),
  tx_acknowledgment_count: counter("tx_acknowledgment_count"),
  round_trip_min: connection("round_trip_times.min"),
  round_trip_median: connection("round_trip_times.median"),
  round_trip_max: connection("round_trip_times.max"),
  round_trip_count: connection("round_trip_times.count"),
  sub_bands: (gateway) => json(at(gateway.connection, "sub_bands")),
};

const lora =
  (member: string) =>
  (uplink: ServerRecord): unknown =>
    at(uplink, `settings.data_rate.lora.${member}`);

/** A frame's port: 0 is absent like every zero, and a frame without a port has no payload either. */
function port(uplink: ServerRecord): unknown {
  const written = at(uplink, "payload.mac_payload.f_port");
  if (written !== undefined) return written;
  return at(uplink, "payload.mac_payload.frm_payload") === undefined ? undefined : 0;
}

function payloadBytes(uplink: ServerRecord): number | undefined {
  const frame = at(uplink, "payload.mac_payload");
  if (frame === undefined) return undefined;
  const payload = at(frame, "frm_payload");
  return typeof payload === "string" ? Buffer.from(payload, "base64").length : 0;
}

/** The largest of a figure over the gateways that heard the frame. */
function best(uplink: ServerRecord, figure: (heard: unknown) => unknown): number | undefined {
  const figures = list(uplink.rx_metadata)
    .map(figure)
    .filter((value) => typeof value === "number");
  return figures.length === 0 ? undefined : Math.max(...figures);
}

const rssi = (heard: unknown) => at(heard, "channel_rssi") ?? at(heard, "rssi");
const snr = (heard: unknown) => at(heard, "snr") ?? 0;

export const UPLINK_COLUMNS: Columns<ServerRecord> = {
  received_at: plain("received_at"),
  type: (uplink) => within(uplink, "payload.m_hdr", "m_type", "JOIN_REQUEST"),
  dev_addr: plain("payload.mac_payload.f_hdr.dev_addr"),
  f_cnt: (uplink) =>
    at(uplink, "payload.mac_payload.full_f_cnt") ?? within(uplink, "payload.mac_payload", "f_hdr.f_cnt", 0),
  f_port: port,
  adr: (uplink) => within(uplink, "payload.mac_payload", "f_hdr.f_ctrl.adr", false),
  ack: (uplink) => within(uplink, "payload.mac_payload", "f_hdr.f_ctrl.ack", false),
  spreading_factor: lora("spreading_factor"),
  bandwidth_hz: lora("bandwidth"),
  coding_rate: lora("coding_rate"),
  channel_index: (uplink) => uplink.device_channel_index ?? 0,
  best_rssi: (uplink) => best(uplink, rssi),
  best_snr: (uplink) => best(uplink, snr),
  gateway_count: (uplink) => list(uplink.rx_metadata).length,
  gateways: (uplink) =>
    json(
      list(uplink.rx_metadata).map((heard) => ({
        gateway_id: at(heard, "gateway_ids.gateway_id"),
        eui: at(heard, "gateway_ids.eui"),
        channel_rssi: rssi(heard),
        snr: snr(heard),
      })),
    ),
  payload_bytes: payloadBytes,
  join_eui: plain("payload.join_request_payload.join_eui"),
  dev_eui: plain("payload.join_request_payload.dev_eui"),
  dev_nonce: plain("payload.join_request_payload.dev_nonce"),
};

/** The uplinks a Network Server keeps of a device, newest first. */
export function uplinksOf(state: ServerRecord): readonly ServerRecord[] {
  return (list(at(state, "mac_state.recent_uplinks")) as readonly ServerRecord[]).toReversed();
}
