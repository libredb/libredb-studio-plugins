import { describe, expect, test } from "bun:test";
import { runRead } from "../../src/read";
import { readRequest } from "../../src/request";
import { captured, IDS } from "../helpers/captured";
import { ADMIN_KEY, TENANT_KEY } from "../helpers/connection";
import type { Answers } from "../helpers/fake-server";
import { captures } from "../helpers/reads";

const { tenant, application, device, gateway } = IDS;

/** One request run: its rows as objects by column, its warnings, and the server. */
async function run(request: object, answers: Answers = {}, admin = false) {
  const { reads, server } = await captures(admin ? ADMIN_KEY : TENANT_KEY, answers);
  const context = { admin, now: Date.now(), ...(admin ? {} : { tenant }) };
  const parsed = readRequest(JSON.stringify(request), context);
  const answer = await runRead(reads, parsed, {
    admin,
    deadline: Date.now() + 20_000,
    signal: new AbortController().signal,
  });
  const rows = answer.rows.map((row) =>
    Object.fromEntries(answer.columns.map((column, index) => [column, row[index]])),
  );
  return { columns: answer.columns, rows, warnings: answer.warnings, server };
}

describe("the lists", () => {
  test("answer the fields of each entry, with its times as text", async () => {
    const devices = await run({ read: "devices", application });
    expect(devices.columns).toEqual([
      "dev_eui",
      "name",
      "description",
      "device_profile_id",
      "device_profile_name",
      "last_seen_at",
      "battery_level",
      "margin",
      "external_power_source",
    ]);
    expect(devices.rows[0]).toMatchObject({
      dev_eui: device,
      name: "freezer-1",
      margin: 10,
      external_power_source: false,
    });
    expect(devices.rows[1]).toMatchObject({ last_seen_at: null, battery_level: null, margin: null });
    const gateways = await run({ read: "gateways" });
    expect(gateways.rows[0]).toMatchObject({ gateway_id: gateway, state: "ONLINE", latitude: 53.5, tenant_id: tenant });
    const groups = await run({ read: "multicastGroups", application });
    expect(groups.rows).toEqual([{ id: IDS.multicastGroup, name: "valves", region: "EU868", group_type: "CLASS_C" }]);
    const applications = await run({ read: "applications" });
    expect(applications.rows.map(({ name }) => name)).toEqual(["cold-store", "metering"]);
    expect(applications.warnings).toEqual([]);
    const tenants = await run({ read: "tenants" }, {}, true);
    expect(tenants.rows[1]).toMatchObject({
      id: tenant,
      name: "Harbour",
      can_have_gateways: true,
      max_device_count: 1_000,
    });
  });

  test("device profiles come together, or the shared or the tenant's own alone", async () => {
    const names = async (request: object) => (await run(request)).rows.map(({ name }) => name);
    expect(await names({ read: "deviceProfiles" })).toEqual(["abp-sensor", "otaa-sensor", "shared-otaa"]);
    expect(await names({ read: "deviceProfiles", shared: true })).toEqual(["shared-otaa"]);
    expect(await names({ read: "deviceProfiles", shared: false })).toEqual(["abp-sensor", "otaa-sensor"]);
  });

  test("a page of more says how to read on, and a page past the end says so", async () => {
    const page = await run({ read: "devices", application, limit: 2 });
    expect(page.rows).toHaveLength(2);
    expect(page.warnings).toEqual(['Rows 1 to 2 of 3. The next ones start at "offset": 2.']);
    const past = await run({ read: "devices", application, offset: 10 });
    expect(past.warnings).toEqual(['No rows: "offset" is past the end of the 3 there are.']);
  });

  test("a server that ignores the limit is cut to it, and the answer says so", async () => {
    const result = Array.from({ length: 1_200 }, (_, index) => ({ dev_eui: String(index) }));
    const ignored = { "DeviceService.List": { result, total_count: 1_200 } };
    const page = await run({ read: "devices", application, limit: 2 }, ignored);
    expect(page.rows).toHaveLength(2);
    expect(page.warnings).toEqual([
      "ChirpStack sent 1,200 rows where 2 were asked for; these are the first 2.",
      'Rows 1 to 2 of 1,200. The next ones start at "offset": 2.',
    ]);
  });

  test("an admin key's empty list may be of an id that does not exist", async () => {
    const empty = await run({ read: "devices", application: IDS.unknownApplication }, {}, true);
    expect(empty.warnings).toEqual(["No rows. ChirpStack also answers this for an id that does not exist."]);
  });
});

describe("metrics", () => {
  test("are one row for each interval and dataset, a measured 0 not told from none", async () => {
    const { columns, rows, warnings } = await run({ read: "deviceMetrics", device });
    expect(columns).toEqual(["time", "metric", "dataset", "value", "kind"]);
    expect(rows).toHaveLength(10);
    expect(rows).toContainEqual(
      expect.objectContaining({ metric: "temperature", dataset: "temperature", value: 21.25, kind: "GAUGE" }),
    );
    expect(warnings).toEqual(["ChirpStack answers 0 for an interval with no data, the same as a measured 0."]);
    const link = await run({ read: "linkMetrics", device });
    expect(new Set(link.rows.map(({ metric }) => metric))).toContain("rx_packets_per_freq");
    expect(link.rows).toContainEqual(expect.objectContaining({ metric: "gw_rssi", value: -44.5 }));
  });

  test("of a gateway warn that the packets of the data rates are no sum", async () => {
    const { warnings, server } = await run({ read: "gatewayMetrics", gateway });
    expect(warnings).toContain("Packets per data rate are not a sum of the packets received.");
    expect(server.received[0]?.request).toMatchObject({ aggregation: "HOUR", start: expect.any(Object) });
  });

  test("are at most 10,000 rows, states included", async () => {
    const data = Array.from({ length: 6_000 }, () => 1);
    const series = { name: "a", kind: "GAUGE", timestamps: [], datasets: [{ label: "a", data }] };
    const states = { firmware: { name: "Firmware", value: "1.4" } };
    const answers = { "DeviceService.GetMetrics": { metrics: { a: series, b: series }, states } };
    const { rows, warnings } = await run({ read: "deviceMetrics", device }, answers);
    expect(rows).toHaveLength(10_000);
    expect(warnings).toContain("ChirpStack sent 12,001 metric rows; these are the first 10,000.");
  });

  test("a time outside the calendar is refused in words of our own", async () => {
    const timestamps = [{ seconds: "99999999999999", nanos: 0 }];
    const series = { name: "a", kind: "GAUGE", timestamps, datasets: [{ label: "a", data: [1] }] };
    const failed = run({ read: "linkMetrics", device }, { "DeviceService.GetLinkMetrics": { errors: series } });
    const error = await failed.catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ kind: "query", message: expect.stringContaining("outside the calendar") });
  });

  test("a device's states are rows of their own", async () => {
    const { rows } = await run(
      { read: "deviceMetrics", device },
      { "DeviceService.GetMetrics": { metrics: {}, states: { firmware: { name: "Firmware", value: "1.4" } } } },
    );
    expect(rows).toEqual([{ time: null, metric: "firmware", dataset: "Firmware", value: "1.4", kind: "STATE" }]);
  });
});

describe("the queue", () => {
  test("answers each downlink's bytes in hex", async () => {
    const { rows } = await run({ read: "queue", device });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ pending: false, confirmed: true, f_port: 12, data_hex: "c0ffee", data_bytes: 3 });
  });

  test("shows its first 1,000", async () => {
    const result = Array.from({ length: 1_200 }, (_, index) => ({ id: String(index), f_port: 1 }));
    const { rows, warnings } = await run(
      { read: "queue", device },
      { "DeviceService.GetQueue": { result, total_count: 1_200 } },
    );
    expect(rows).toHaveLength(1_000);
    expect(warnings).toEqual(["The queue holds 1,200 downlinks; these are the first 1,000."]);
  });
});

describe("the streams", () => {
  test("a device's events carry what the event says, and its whole body", async () => {
    const { rows, warnings } = await run({ read: "deviceEvents", device, seconds: 1 });
    const { entries = [] } = captured("tenant", "InternalService.StreamDeviceEvents", { dev_eui: device });
    expect(rows).toHaveLength(entries.length);
    expect(rows[0]).toMatchObject({
      event: "up",
      dev_addr: "01020304",
      f_port: 2,
      f_cnt: 0,
      dr: 5,
      data_hex: "00d25a",
    });
    expect(rows[0]?.body).toMatchObject({ object: { temperature: 21, battery: 90 } });
    // ChirpStack writes the status and the uplink that carried it in either order.
    expect(rows.find(({ event }) => event === "status")).toMatchObject({ f_port: null, data_hex: null });
    expect(warnings).toEqual(["This is what ChirpStack retained and sent in 1 second, not a history."]);
  });

  test("frames carry their radio facts, a downlink its gateway", async () => {
    const { rows } = await run({ read: "gatewayFrames", gateway, seconds: 1 });
    expect(rows[0]).toMatchObject({
      frame: "UnconfirmedDataUp",
      dev_addr: "01020304",
      dev_eui: null,
      frequency: 868_100_000,
      spreading_factor: 7,
      bandwidth: 125_000,
      gateway_id: gateway,
    });
    const { rows: device_rows } = await run({ read: "deviceFrames", device, seconds: 1 });
    expect(device_rows.find(({ frame }) => frame === "UnconfirmedDataDown")).toMatchObject({
      gateway_id: gateway,
      dev_eui: device,
    });
  });

  test("a window cut by its limit says so", async () => {
    const { rows, warnings } = await run({ read: "gatewayFrames", gateway, limit: 2 });
    expect(rows).toHaveLength(2);
    expect(warnings).toContain('The window ended at its limit of 2 entries; "limit" takes up to 500.');
  });

  test("an empty window asks whether the device exists before it says there was nothing", async () => {
    const quiet = await run(
      { read: "deviceEvents", device: IDS.quietDevice, seconds: 1 },
      {
        "DeviceService.Get": { device: { dev_eui: IDS.quietDevice } },
      },
    );
    expect(quiet.rows).toEqual([]);
    expect(quiet.server.received.map(({ method }) => method)).toEqual([
      "InternalService.StreamDeviceEvents",
      "DeviceService.Get",
    ]);
    const unknown = run(
      { read: "deviceEvents", device: IDS.unknownDevice, seconds: 1 },
      { "InternalService.StreamDeviceEvents": [] },
      true,
    );
    expect(await unknown.catch((error: { code?: number }) => error.code)).toBe(5);
  });

  test("an entry whose body is no JSON stays, its body empty, and is counted", async () => {
    const entry = (id: string, body: string) => ({ id, description: "up", body });
    const entries = [entry("1-0", '{"fPort":1}'), entry("2-0", "PLANTED"), entry("3-0", '{"fPort":3}')];
    const { rows, warnings } = await run(
      { read: "deviceEvents", device, limit: 3 },
      { "InternalService.StreamDeviceEvents": entries },
    );
    expect(rows.map(({ stream_id, f_port }) => [stream_id, f_port])).toEqual([
      ["1-0", 1],
      ["2-0", null],
      ["3-0", 3],
    ]);
    expect(rows[1]?.body).toBeNull();
    expect(warnings).toContain("1 entry had a body that is not JSON; it is shown with an empty body.");
    expect(JSON.stringify(warnings)).not.toContain("PLANTED");
  });

  test("a payload's own variables are shown with their values", async () => {
    const object = { variables: { temp: 21.5 } };
    const { rows, warnings } = await run(
      { read: "deviceEvents", device, limit: 1 },
      { "InternalService.StreamDeviceEvents": [{ id: "1-0", description: "up", body: JSON.stringify({ object }) }] },
    );
    expect(rows[0]?.body).toEqual({ object });
    expect(warnings.join()).not.toContain("left out");
  });

  test("keys inside an entry are left out and named, and a large cell is cut", async () => {
    const body = JSON.stringify({
      devAddr: "01020304",
      joinServerContext: { sessionKeyId: "PLANTED" },
      nested: [{ root_wor_s_key: "PLANTED" }],
      filler: "x".repeat(70_000),
    });
    const { rows, warnings } = await run(
      { read: "deviceEvents", device, limit: 1 },
      { "InternalService.StreamDeviceEvents": [{ id: "1-0", description: "up", body }] },
    );
    expect(JSON.stringify(rows)).not.toContain("PLANTED");
    expect(warnings).toContain("Fields that carry keys were left out: joinServerContext, root_wor_s_key.");
    expect(rows[0]?.body).toHaveLength(65_536);
    expect(warnings).toContain("1 cell was longer than 65,536 characters and is cut to that.");
  });
});
