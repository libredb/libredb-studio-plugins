/** The grid of each read: its columns, and the row of one entry, metric interval, downlink or stream entry. */
import type { ListName, StreamName } from "./request";
import type {
  ApplicationItem,
  DeviceItem,
  DeviceProfileItem,
  GatewayItem,
  Metric,
  MulticastGroupItem,
  QueueItem,
  StreamEntry,
  TenantItem,
  Timestamp,
} from "./messages";
import { isoTime } from "./time";

/** The most text of one cell that holds a body or a payload. */
const CELL_CHARACTERS = 65_536;

export type Row = Readonly<Record<string, unknown>>;

export interface Grid {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
}

/** The columns of every list, each a field of its entry or of the location or device status the entry holds. */
const LIST_COLUMNS: Readonly<Record<ListName, readonly string[]>> = {
  tenants: [
    "id",
    "name",
    "can_have_gateways",
    "max_gateway_count",
    "max_device_count",
    "created_at",
    "updated_at",
  ] satisfies (keyof TenantItem)[],
  applications: ["id", "name", "description", "created_at", "updated_at"] satisfies (keyof ApplicationItem)[],
  gateways: [
    "gateway_id",
    "name",
    "description",
    "state",
    "last_seen_at",
    "latitude",
    "longitude",
    "altitude",
    "location_source",
    "tenant_id",
  ],
  deviceProfiles: [
    "id",
    "name",
    "region",
    "mac_version",
    "reg_params_revision",
    "supports_otaa",
    "supports_class_b",
    "supports_class_c",
    "created_at",
  ] satisfies (keyof DeviceProfileItem)[],
  devices: [
    "dev_eui",
    "name",
    "description",
    "device_profile_id",
    "device_profile_name",
    "last_seen_at",
    "battery_level",
    "margin",
    "external_power_source",
  ],
  multicastGroups: ["id", "name", "region", "group_type"] satisfies (keyof MulticastGroupItem)[],
};
const METRIC_COLUMNS = ["time", "metric", "dataset", "value", "kind"];
const QUEUE_COLUMNS = [
  "id",
  "pending",
  "confirmed",
  "f_port",
  "f_cnt_down",
  "encrypted",
  "expires_at",
  "data_hex",
  "data_bytes",
];
const EVENT_COLUMNS = ["time", "event", "dev_addr", "f_port", "f_cnt", "dr", "data_hex", "stream_id", "body"];
const FRAME_COLUMNS = [
  "time",
  "frame",
  "dev_addr",
  "dev_eui",
  "frequency",
  "spreading_factor",
  "bandwidth",
  "gateway_id",
  "stream_id",
  "body",
];

/** Rows by column, a member the row lacks as null and a timestamp as its text. */
function gridOf(columns: readonly string[], rows: readonly Row[]): Grid {
  const cell = (value: unknown, column: string) =>
    column.endsWith("_at") && typeof value === "object" && value !== null
      ? isoTime(value as Timestamp)
      : (value ?? null);
  return { columns, rows: rows.map((row) => columns.map((column) => cell(row[column], column))) };
}

export function listGrid(read: ListName, items: readonly object[]): Grid {
  const rows = items.map((item): Row => {
    const { location } = item as GatewayItem;
    const { device_status: status } = item as DeviceItem;
    return { ...item, ...location, ...(location && { location_source: location.source }), ...status };
  });
  return gridOf(LIST_COLUMNS[read], rows);
}

/**
 * One row for each interval of each dataset of each metric, then one for each state a device reports: the first `most`
 * of them, and how many there are.
 */
export function metricsGrid(
  metrics: Readonly<Record<string, Metric | null>>,
  states: Readonly<Record<string, { readonly name: string; readonly value: string }>>,
  most: number,
): Grid & { readonly total: number } {
  const rows: Row[] = [];
  let total = 0;
  const add = (row: () => Row) => {
    if (total++ < most) rows.push(row());
  };
  for (const [metric, series] of Object.entries(metrics))
    for (const { label, data } of series?.datasets ?? [])
      for (const [index, value] of data.entries())
        add(() => {
          const time = series?.timestamps[index];
          return { time: time && isoTime(time), metric, dataset: label, value, kind: series?.kind };
        });
  for (const [metric, { name, value }] of Object.entries(states))
    add(() => ({ metric, dataset: name, value, kind: "STATE" }));
  return { ...gridOf(METRIC_COLUMNS, rows), total };
}

export function queueGrid(items: readonly QueueItem[]): Grid {
  return gridOf(
    QUEUE_COLUMNS,
    items.map((item) => ({
      ...item,
      pending: item.is_pending,
      encrypted: item.is_encrypted,
      data_hex: item.data.toString("hex"),
      data_bytes: item.data.length,
    })),
  );
}

/** The value at a path of a parsed body, where it is text or a number; the body's shape is the server's. */
function at(body: unknown, ...path: readonly (string | number)[]): string | number | undefined {
  let value = body;
  for (const step of path) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, step)) return undefined;
    value = (value as Record<string | number, unknown>)[step];
  }
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function eventRow({ description, body }: StreamEntry): Row {
  const data = at(body, "data");
  return {
    event: description,
    dev_addr: at(body, "devAddr"),
    f_port: at(body, "fPort"),
    f_cnt: at(body, "fCnt"),
    dr: at(body, "dr"),
    data_hex: typeof data === "string" ? Buffer.from(data, "base64").toString("hex") : undefined,
  };
}

/** A frame's facts: its addresses from the entry's properties, empty where ChirpStack does not know one. */
function frameRow({ description, properties, body }: StreamEntry): Row {
  return {
    frame: description,
    dev_addr: properties.DevAddr || undefined,
    dev_eui: properties.DevEUI || undefined,
    frequency: at(body, "tx_info", "frequency"),
    spreading_factor: at(body, "tx_info", "modulation", "lora", "spreadingFactor"),
    bandwidth: at(body, "tx_info", "modulation", "lora", "bandwidth"),
    gateway_id: properties["Gateway ID"] ?? at(body, "rx_info", 0, "gatewayId"),
  };
}

/** The grid of a window, and how many of its cells were cut. */
export function streamGrid(read: StreamName, entries: readonly StreamEntry[]): Grid & { readonly cut: number } {
  let cut = 0;
  const bounded = <Value>(value: Value, text: string | undefined): Value | string => {
    if (text === undefined || text.length <= CELL_CHARACTERS) return value;
    cut++;
    return text.slice(0, CELL_CHARACTERS);
  };
  const rowOf = read === "deviceEvents" ? eventRow : frameRow;
  const rows = entries.map((entry): Row => {
    const row = rowOf(entry);
    return {
      ...row,
      time: entry.time && isoTime(entry.time),
      stream_id: entry.id,
      ...(typeof row.data_hex === "string" ? { data_hex: bounded(row.data_hex, row.data_hex) } : {}),
      body: bounded(entry.body, JSON.stringify(entry.body)),
    };
  });
  return { ...gridOf(read === "deviceEvents" ? EVENT_COLUMNS : FRAME_COLUMNS, rows), cut };
}

/** The sentence for the cells `streamGrid` cut. */
export function cutCells(cut: number): string {
  const limit = CELL_CHARACTERS.toLocaleString("en-US");
  return cut === 1
    ? `1 cell was longer than ${limit} characters and is cut to that.`
    : `${cut} cells were longer than ${limit} characters and are cut to that.`;
}
