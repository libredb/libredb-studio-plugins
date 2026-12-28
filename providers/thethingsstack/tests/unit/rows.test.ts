/**
 * The columns of each read and how a record becomes a row. The server leaves a zero out of its JSON, so an absent
 * member is that zero where its record is present, and null where the record is not.
 */
import { describe, expect, test } from "bun:test";
import {
  APPLICATION_COLUMNS,
  type Columns,
  DEVICE_COLUMNS,
  DEVICE_DETAIL_COLUMNS,
  GATEWAY_COLUMNS,
  GATEWAY_DETAIL_COLUMNS,
  toRow,
  UPLINK_COLUMNS,
  uplinksOf,
} from "../../src/rows";
import { capturedBody } from "../helpers/captures";

function keyed<Source>(columns: Columns<Source>, source: Source): Record<string, unknown> {
  const row = toRow(columns, source);
  return Object.fromEntries(Object.keys(columns).map((name, at) => [name, row[at]]));
}

const DEVICE = "/applications/app1/devices/otaa-1";
const detail = (id: string) => {
  const path = `/applications/app1/devices/${id}`;
  return { registry: capturedBody(path), network: capturedBody(`/ns${path}`), application: undefined };
};

describe("lists", () => {
  test("an application", () => {
    expect(keyed(APPLICATION_COLUMNS, capturedBody("/applications/app1"))).toMatchObject({
      application_id: "app1",
      name: "Field sensors",
      description: "Soil probes",
    });
    expect(keyed(APPLICATION_COLUMNS, {})).toEqual({
      application_id: null,
      name: null,
      description: null,
      created_at: null,
      updated_at: null,
    });
  });

  test("a device, with the position its user set", () => {
    expect(keyed(DEVICE_COLUMNS, capturedBody(DEVICE))).toMatchObject({
      device_id: "otaa-1",
      dev_eui: "70B3D57ED0000001",
      join_eui: "70B3D57ED0000000",
      brand_id: "acme",
      model_id: "probe",
      hardware_version: null,
      latitude: 52.1,
      longitude: 4.9,
      altitude: 0,
      location_source: "SOURCE_REGISTRY",
      attributes: '{"site":"north"}',
      network_server_address: "localhost",
    });
  });

  test("a device without a position has none, and one on the equator has a zero", () => {
    expect(keyed(DEVICE_COLUMNS, { ids: {} })).toMatchObject({ latitude: null, altitude: null, location_source: null });
    const equator = { locations: { user: { longitude: 6.6 } } };
    expect(keyed(DEVICE_COLUMNS, equator)).toMatchObject({ latitude: 0, longitude: 6.6, altitude: 0 });
  });

  test("a gateway, with its first antenna's position", () => {
    expect(keyed(GATEWAY_COLUMNS, capturedBody("/gateways/gw1"))).toMatchObject({
      gateway_id: "gw1",
      gateway_eui: "00800000A0001234",
      frequency_plan_ids: '["EU_863_870_TTN"]',
      status_public: false,
      location_public: false,
      latitude: 52.37,
      longitude: 4.88,
      altitude: 12,
      antennas: 1,
    });
    expect(keyed(GATEWAY_COLUMNS, capturedBody("/gateways/gw-never"))).toMatchObject({ latitude: null, antennas: 0 });
  });
});

describe("one device", () => {
  test("holds its session and radio state beside its entry", () => {
    const application = capturedBody(`/as${DEVICE}`);
    const { session } = capturedBody(`/ns${DEVICE}`) as { session: { dev_addr: string } };
    expect(keyed(DEVICE_DETAIL_COLUMNS, { ...detail("otaa-1"), application })).toMatchObject({
      device_id: "otaa-1",
      network_state: "registered",
      dev_addr: session.dev_addr,
      device_class: "CLASS_A",
      frequency_plan_id: "EU_863_870_TTN",
      lorawan_version: "MAC_V1_0_3",
      supports_join: true,
      supports_class_b: false,
      adr_data_rate_index: 5,
      adr_tx_power_index: 0,
      adr_nb_trans: 1,
      rx1_delay: 5,
      rx2_data_rate_index: 3,
      rx2_frequency_hz: 869_525_000,
      last_n_f_cnt_down: 0,
      battery_fraction: 0.78656125,
      power_state: "POWER_BATTERY",
      downlink_margin: 9,
      formatter: "FORMATTER_JAVASCRIPT",
    });
  });

  test("whose session has no frame yet reads zero, and a figure of a status it never sent reads null", () => {
    expect(keyed(DEVICE_DETAIL_COLUMNS, detail("abp-3"))).toMatchObject({
      last_f_cnt_up: 0,
      recent_uplinks: 0,
      supports_join: false,
      battery_fraction: null,
      power_state: null,
      downlink_margin: null,
      last_dev_status_received_at: null,
      formatter: null,
    });
    const status = { last_dev_status_received_at: "2026-12-28T06:21:15Z", battery_percentage: 0.5 };
    expect(keyed(DEVICE_DETAIL_COLUMNS, { registry: {}, network: status, application: { ids: {} } })).toMatchObject({
      battery_fraction: 0.5,
      power_state: "POWER_UNKNOWN",
      downlink_margin: 0,
      dev_addr: null,
      last_f_cnt_up: null,
      device_class: null,
      adr_data_rate_index: null,
      recent_uplinks: 0,
      formatter: "FORMATTER_NONE",
    });
  });

  test("that the Network Server does not know has no figure at all", () => {
    const row = keyed(DEVICE_DETAIL_COLUMNS, {
      registry: capturedBody(DEVICE),
      network: undefined,
      application: undefined,
    });
    const own = Object.keys(DEVICE_DETAIL_COLUMNS).slice(Object.keys(DEVICE_COLUMNS).length);
    expect(row.network_state).toBe("not registered");
    expect(own.filter((name) => row[name] !== null)).toEqual(["network_state"]);
  });
});

describe("one gateway", () => {
  test("holds its connection, its counters as the text the server sends", () => {
    const connection = capturedBody("/gs/gateways/gw1/connection/stats");
    const { round_trip_times: times, uplink_count, downlink_count } = connection as Record<string, never>;
    expect(typeof uplink_count).toBe("string");
    const row = keyed(GATEWAY_DETAIL_COLUMNS, { registry: capturedBody("/gateways/gw1"), connection });
    expect(row).toMatchObject({
      connection_state: "connected",
      protocol: "udp",
      remote_ip: (connection.gateway_remote_address as { ip: string }).ip,
      uplink_count,
      downlink_count,
      round_trip_median: (times as { median: string }).median,
      round_trip_count: (times as { count: number }).count,
    });
    expect(JSON.parse(String(row.sub_bands))).toHaveLength(1);
  });

  test("that is gone is not connected, with the counters of its last connection", () => {
    const connection = capturedBody("/gs/gateways/gw-gone/connection/stats");
    expect(connection.connected_at).toBeUndefined();
    const row = keyed(GATEWAY_DETAIL_COLUMNS, { registry: capturedBody("/gateways/gw-gone"), connection });
    expect(row).toMatchObject({
      connection_state: "not connected",
      connected_at: null,
      disconnected_at: connection.disconnected_at,
      protocol: "udp",
      last_uplink_received_at: connection.last_uplink_received_at,
      uplink_count: "1",
      // The server leaves a 0 out, and also a count it had not stored when the connection ended.
      downlink_count: null,
    });
  });

  test("a counter that is not there is 0 on a connection, and nothing without one", () => {
    const connected = keyed(GATEWAY_DETAIL_COLUMNS, { registry: {}, connection: { protocol: "ws" } });
    expect(connected).toMatchObject({ connection_state: "connected", disconnected_at: null });
    expect(connected).toMatchObject({ uplink_count: "0", tx_acknowledgment_count: "0", round_trip_count: null });
    const row = keyed(GATEWAY_DETAIL_COLUMNS, { registry: {}, connection: undefined });
    expect(row).toMatchObject({ connection_state: "not connected", uplink_count: null, sub_bands: null });
  });
});

describe("uplinks", () => {
  const network = capturedBody(`/ns${DEVICE}`);

  test("come newest first", () => {
    const times = uplinksOf(network).map((uplink) => String(uplink.received_at));
    expect(times.length).toBeGreaterThan(2);
    expect(times).toEqual([...times].sort().reverse());
    expect(uplinksOf(capturedBody("/ns/applications/app1/devices/abp-3"))).toEqual([]);
  });

  test("a data frame has its header, its radio figures and its length, and never its payload", () => {
    const [first] = uplinksOf(capturedBody("/ns/applications/app1/devices/abp-2"));
    const row = keyed(UPLINK_COLUMNS, first as Record<string, unknown>);
    expect(row).toMatchObject({
      type: "UNCONFIRMED_UP",
      dev_addr: "01000002",
      f_cnt: 1,
      f_port: 2,
      adr: true,
      ack: false,
      spreading_factor: 9,
      bandwidth_hz: 125_000,
      coding_rate: "4/5",
      channel_index: 1,
      best_rssi: -42,
      best_snr: 9.5,
      gateway_count: 1,
      gateways: '[{"gateway_id":"gw1","eui":"00800000A0001234","channel_rssi":-42,"snr":9.5}]',
      payload_bytes: 3,
      join_eui: null,
      dev_nonce: null,
    });
    expect(JSON.stringify(row)).not.toContain("n+Jx");
  });

  test("a join request has its ids and no frame counter", () => {
    const join = uplinksOf(network).at(-1) as Record<string, unknown>;
    expect(keyed(UPLINK_COLUMNS, join)).toMatchObject({
      type: "JOIN_REQUEST",
      join_eui: "70B3D57ED0000000",
      dev_eui: "70B3D57ED0000001",
      dev_nonce: "0001",
      dev_addr: null,
      f_cnt: null,
      adr: null,
      payload_bytes: null,
    });
  });

  test("the best figures are over every gateway, and a frame no gateway described has none", () => {
    const heard = { rx_metadata: [{ channel_rssi: -110, snr: -5 }, { rssi: -90 }, { channel_rssi: -99, snr: -1 }] };
    expect(keyed(UPLINK_COLUMNS, heard)).toMatchObject({ best_rssi: -90, best_snr: 0, gateway_count: 3 });
    expect(keyed(UPLINK_COLUMNS, {})).toMatchObject({ best_rssi: null, best_snr: null, gateway_count: 0 });
  });

  test("a frame with a payload on port 0 says port 0, and one without a port says nothing", () => {
    const frame = (payload: object) => keyed(UPLINK_COLUMNS, { payload: { m_hdr: {}, mac_payload: payload } });
    expect(frame({ frm_payload: "AA==" })).toMatchObject({ f_port: 0, payload_bytes: 1, f_cnt: 0 });
    expect(frame({ f_hdr: { f_opts: "Bg==" } })).toMatchObject({ f_port: null, payload_bytes: 0 });
  });
});
