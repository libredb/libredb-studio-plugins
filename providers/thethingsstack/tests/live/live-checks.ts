/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (thethingsstack-live.ts writes it) with the bundle's path, the server's ports, the
 * authorities, the API keys and the secrets the server holds. It prints one line for each check, never a key, and
 * exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly httpPort: number;
  readonly httpsPort: number;
  readonly ca: string;
  readonly otherCa: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  readonly manyDevices: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for secrets in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

/** Every name but the server's own resolves to this machine, so a certificate can be read under another name. */
const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) =>
    resolve(host.endsWith(".example") ? "127.0.0.1" : host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 30_000,
  signal: AbortSignal.timeout(30_000),
  env: { get: () => undefined },
  socketEgress,
});
const policy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

async function open(key: string, connection: object = {}, rest: object = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "thethingsstack",
    connectionId: "live",
    connection: { host: "127.0.0.1", port: input.httpPort, password: key, ...connection },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy,
    ...rest,
  });
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
    passed += 1;
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer));
  return answer;
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));

async function read(handle: Loose, request: object, page: object = { unlimited: true }) {
  const answer = await impl.console.execute(handle, { statement: JSON.stringify(request), page }, context());
  const [result] = answer.results;
  const batch = await result.next({ maxRows: 100_000, maxBytes: 100_000_000, measure: () => 1 });
  await result.close();
  const names = result.columns.map((column: { name: string }) => column.name);
  const rows = batch.rows.map((row: unknown[]) =>
    Object.fromEntries(names.map((name: string, at: number) => [name, row[at]])),
  ) as Record<string, unknown>[];
  note([rows, answer.warnings]);
  return { rows, warnings: answer.warnings as { message: string }[] };
}

const source = async (handle: Loose, path: string[], kind: string) => {
  const document = note(await impl.objects.source(handle, { path, kind }, context()));
  return Object.fromEntries(document.parts.map((part: Loose) => [part.id, part.text ?? part.unavailable])) as Record<
    string,
    string
  >;
};
const names = (answer: Loose, member: string) => answer[member].map((each: { name: string }) => each.name);

/**
 * What a write would move, asked of the server without the package: when each device of `app1` was last changed in each of its
 * three registries, its downlink counter and its downlinks, and when each application and gateway was last changed.
 */
async function serverState(): Promise<string> {
  const ask = async (path: string): Promise<Loose> => {
    const response = await fetch(`http://127.0.0.1:${input.httpPort}/api/v3${path}`, {
      headers: { authorization: `Bearer ${input.keys.everything}` },
    });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return response.json();
  };
  const changed = (records: Loose[]) => records.map((each) => [each.ids, each.updated_at]);
  const { end_devices: devices } = await ask("/applications/app1/devices?field_mask=name");
  const state: unknown[] = [
    changed(devices),
    changed((await ask("/applications?field_mask=name")).applications),
    changed((await ask("/gateways?field_mask=name")).gateways),
  ];
  for (const id of devices.map((each: Loose) => each.ids.device_id).filter((each: string) => each !== "is-only")) {
    // oxlint-disable-next-line no-await-in-loop -- one device at a time, in the order of the list.
    const network = await ask(
      `/ns/applications/app1/devices/${id}?field_mask=session.last_n_f_cnt_down,mac_state.recent_downlinks`,
    );
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const application = await ask(`/as/applications/app1/devices/${id}?field_mask=session.last_a_f_cnt_down`);
    const downlinks = network.mac_state?.recent_downlinks?.length ?? 0;
    must(typeof network.updated_at === "string" && typeof application.updated_at === "string", `${id} has no time`);
    state.push([id, network.updated_at, network.session?.last_n_f_cnt_down ?? 0, downlinks]);
    state.push([id, application.updated_at, application.session?.last_a_f_cnt_down ?? 0]);
  }
  return JSON.stringify(state);
}
const before = await serverState();

const sessions: Record<string, Loose> = {};
for (const [owner, key] of Object.entries(input.keys)) {
  // oxlint-disable-next-line no-await-in-loop -- one key at a time, so a failure names it.
  await check(`a key opens: ${owner}`, async () => {
    sessions[owner] = await open(key);
  });
}

await check("Test Connection's cautions name what each key is", async () => {
  const cautions = async (owner: string) =>
    note(await impl.testConnection.check(sessions[owner], context())).cautions.map((each: { id: string }) => each.id);
  equal(await cautions("application"), []);
  equal(await cautions("gateway"), []);
  equal(await cautions("organization"), []);
  equal(await cautions("user"), []);
  equal(await cautions("administrator"), ["admin-key"]);
  equal(await cautions("applicationInfo"), ["missing-rights"]);
  equal(await cautions("everything"), ["wide-rights", "admin-key"]);
});

await check("each kind of key has its own containers", async () => {
  const containers = async (owner: string) =>
    names(await tree(sessions[owner], { action: "containers" }), "containers");
  equal(await containers("application"), ["app1"]);
  equal(await containers("gateway"), ["Gateways"]);
  equal(await containers("organization"), ["app1", "Gateways"]);
  equal(await containers("user"), ["app1", "Gateways"]);
  equal(await containers("administrator"), ["app1", "app2", "Gateways"]);
});

await check("the tree counts and lists devices and gateways", async () => {
  const handle = sessions.organization;
  equal(await tree(handle, { action: "count", container: ["app1"] }), { counts: { device: { count: 6 } } });
  equal(await tree(handle, { action: "count", container: ["Gateways"] }), { counts: { gateway: { count: 3 } } });
  const devices = await tree(handle, { action: "list", container: ["app1"], kind: "device" });
  equal(names(devices, "objects"), ["abp-2", "abp-3", "abp-4", "abp-5", "is-only", "otaa-1"]);
  equal(devices.objects[1].status, "never seen");
  must(devices.objects[0].status === undefined, "a device that was activated says it was never seen");
  must(devices.objects[5].status === undefined, "a device that was seen says it never was");
  const gateways = await tree(handle, { action: "list", container: ["Gateways"], kind: "gateway" });
  equal(names(gateways, "objects"), ["gw-gone", "gw-never", "gw1"]);
  const own = await tree(sessions.gateway, { action: "list", container: ["Gateways"], kind: "gateway" });
  equal(names(own, "objects"), ["gw1"]);
});

await check("a list longer than one page of the server is read whole, and windows of it are exact", async () => {
  const handle = sessions.administrator;
  const counted = await tree(handle, { action: "count", container: ["app2"] });
  equal(counted.counts.device.count, input.manyDevices);
  const listed = await tree(handle, { action: "list", container: ["app2"], kind: "device" });
  equal(new Set(names(listed, "objects")).size, input.manyDevices);
  const request = { read: "devices", application: "app2" };
  const { rows } = await read(handle, request);
  equal(rows.length, input.manyDevices);
  const ids = rows.map((row) => row.device_id);
  for (const page of [
    { limit: 50, offset: 100 },
    { limit: 50, offset: 975 },
    // Studio's second and third page at its default of 500 rows, each with the one row more it asks for.
    { limit: 501, offset: 500 },
    { limit: 501, offset: 1_000 },
    { limit: 30, offset: 1_040 },
    { limit: 10, offset: 2_000 },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one window at a time, so a failure names it.
    const window = await read(handle, request, page);
    equal(
      window.rows.map((row) => row.device_id),
      ids.slice(page.offset, page.offset + page.limit),
    );
  }
});

await check("a device's document has its three parts", async () => {
  const parts = await source(sessions.application, ["app1", "otaa-1"], "device");
  equal(JSON.parse(parts.registry as string).name, "Probe otaa-1");
  must(JSON.parse(parts.network as string).session.last_f_cnt_up > 0, "the session has no frame");
  must((parts.formatter as string).startsWith("function decodeUplink"), "the formatter is not the stored script");
  const alone = await source(sessions.application, ["app1", "is-only"], "device");
  equal(alone.network, "The device is not registered in the Network Server.");
  equal(alone.formatter, "The device is not registered in the Application Server.");
});

await check("a gateway's document has its connection, or says there is none", async () => {
  const parts = await source(sessions.gateway, ["Gateways", "gw1"], "gateway");
  equal(JSON.parse(parts.connection as string).protocol, "udp");
  const never = await source(sessions.organization, ["Gateways", "gw-never"], "gateway");
  equal(never.connection, "The gateway is not connected to this Gateway Server.");
  const gone = await source(sessions.organization, ["Gateways", "gw-gone"], "gateway");
  must(
    typeof JSON.parse(gone.connection as string).disconnected_at === "string",
    "the end of the connection is not there",
  );
});

await check("the lists are read in the order asked for", async () => {
  const { rows } = await read(sessions.application, { read: "devices", application: "app1", order: "-device_id" });
  equal(rows[0]?.device_id, "otaa-1");
  const seenLast = await read(sessions.application, { read: "devices", application: "app1", order: "last_seen_at" });
  equal(seenLast.rows.length, 6);
  equal((await read(sessions.application, { read: "applications" })).rows[0]?.name, "Field sensors");
  equal((await read(sessions.administrator, { read: "applications", order: "-name" })).rows.length, 2);
});

await check("the server follows every order the request takes: a leading - turns each one round", async () => {
  const orders = {
    applications: ["application_id", "name", "created_at"],
    devices: ["device_id", "name", "created_at", "last_seen_at"],
    gateways: ["gateway_id", "name", "created_at"],
  };
  for (const [list, taken] of Object.entries(orders)) {
    for (const order of taken) {
      const rows = async (written: string) => {
        const request = { read: list, order: written, ...(list === "devices" ? { application: "app1" } : {}) };
        return (await read(sessions.administrator, request)).rows.map((row) => row[`${list.slice(0, -1)}_id`]);
      };
      // oxlint-disable-next-line no-await-in-loop -- one order at a time, so a failure names it.
      const [up, down] = [await rows(order), await rows(`-${order}`)];
      must(up.length > 1, `${list} by ${order} has too few rows to have an order`);
      equal(down, up.toReversed());
    }
  }
});

await check("one device is a row of its three servers", async () => {
  const joined = await read(sessions.application, { read: "device", application: "app1", device: "otaa-1" });
  const [row] = joined.rows;
  equal(
    [row?.network_state, row?.device_class, row?.supports_join, row?.formatter],
    ["registered", "CLASS_A", true, "FORMATTER_JAVASCRIPT"],
  );
  equal(row?.rx2_frequency_hz, 869_525_000);
  must(typeof row?.last_dev_status_received_at === "string", "the device's status answer is not there");
  must(Math.abs(Number(row?.battery_fraction) - 199 / 253) < 1e-6, "the device's battery is not the share it reported");
  equal(row?.downlink_margin, 9);
  const alone = await read(sessions.application, { read: "device", application: "app1", device: "is-only" });
  equal(alone.rows[0]?.network_state, "not registered");
});

await check("the uplinks come newest first and without their payload", async () => {
  const { rows, warnings } = await read(sessions.application, {
    read: "uplinks",
    application: "app1",
    device: "otaa-1",
  });
  must(rows.length >= 5, `only ${rows.length} uplinks`);
  equal(rows.at(-1)?.type, "JOIN_REQUEST");
  const times = rows.map((row) => String(row.received_at));
  equal(times, times.toSorted().toReversed());
  equal(rows.at(-2)?.payload_bytes, 2);
  must(warnings[0]?.message.includes("last 20 uplinks") === true, "the warning is not there");
});

await check("one gateway is a row with its connection", async () => {
  const [row] = (await read(sessions.gateway, { read: "gateway", gateway: "gw1" })).rows;
  equal([row?.connection_state, row?.protocol], ["connected", "udp"]);
  must(Number(row?.uplink_count) > 0, "the gateway has no uplink");
  const [never] = (await read(sessions.organization, { read: "gateway", gateway: "gw-never" })).rows;
  equal(never?.connection_state, "not connected");
  const [gone] = (await read(sessions.organization, { read: "gateway", gateway: "gw-gone" })).rows;
  equal([gone?.connection_state, gone?.connected_at, gone?.uplink_count], ["not connected", null, "1"]);
  must(typeof gone?.disconnected_at === "string", "the end of the connection is not there");
});

await check("health and the overview answer for each kind of key", async () => {
  for (const [owner, metrics] of [
    ["application", [6]],
    ["gateway", ["Yes"]],
    ["organization", [1, 3]],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one key at a time, so a failure names it.
    const health = note(await impl.health(sessions[owner], context()));
    must(health.description.endsWith(owner), `${owner}: ${health.description}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { overview } = note(await impl.monitoring.panel(sessions[owner], { panel: "overview" }, context()));
    equal(
      overview.metrics.map((each: { value: unknown }) => each.value),
      metrics,
    );
  }
});

await check("a missing right is named, and hides one count and not the tree", async () => {
  const handle = sessions.applicationInfo;
  const { counts } = await tree(handle, { action: "count", container: ["app1"] });
  must(counts.device.unavailable.includes("It lacks RIGHT_APPLICATION_DEVICES_READ."), counts.device.unavailable);
  const refused = await refusal(read(handle, { read: "devices", application: "app1" }));
  must(refused.includes("It lacks RIGHT_APPLICATION_DEVICES_READ."), refused);
});

await check("what is not there is named by its id", async () => {
  const device = await refusal(read(sessions.application, { read: "device", application: "app1", device: "nope" }));
  must(device.startsWith("Not found: end device nope of application app1."), device);
  const application = await refusal(read(sessions.organization, { read: "devices", application: "nope" }));
  must(/Not found: application nope\.|may not read/.test(application), application);
});

await check("a mistyped, an unknown and a wrong key are refused as keys", async () => {
  const known = input.keys.application as string;
  const wrong = `${known.slice(0, -6)}${known.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA"}`;
  for (const key of ["mistyped", `NNSXS.${"A".repeat(39)}.${"A".repeat(52)}`, wrong]) {
    // oxlint-disable-next-line no-await-in-loop -- one key at a time, so a failure names it.
    const refused = await refusal(open(key));
    must(refused.includes("did not accept this API key"), refused);
    must(!refused.includes(key) || key === "mistyped", "the refusal repeats the key");
  }
});

await check("TLS is checked: the server's authority and name are taken, any other is refused", async () => {
  const key = input.keys.application as string;
  const tls = (mode: string, caCert?: string) => ({ tls: { mode, ...(caCert === undefined ? {} : { caCert }) } });
  const port = input.httpsPort;
  for (const host of ["localhost", "127.0.0.1"]) {
    // oxlint-disable-next-line no-await-in-loop -- one host at a time, so a failure names it.
    await impl.close(await open(key, { host, port }, tls("verify-full", input.ca)), context());
  }
  await impl.close(await open(key, { port }, tls("require")), context());
  await refusal(open(key, { port }, tls("verify-system")));
  await refusal(open(key, { port }, tls("verify-full", input.otherCa)));
  await refusal(open(key, { host: "other.example", port }, tls("verify-full", input.ca)));
  await refusal(open(key, { port: input.httpPort }, tls("verify-full", input.ca)));
  await refusal(open(key, { port }));
});

await check("with a second host for the Identity Server, the main host answers the test of every key", async () => {
  const cautions = async (handle: Loose) => note(await impl.testConnection.check(handle, context()));
  const compare = async (owner: string, key: string) => {
    const handle = await open(key, { identityServerHost: "localhost" });
    equal(await cautions(handle), await cautions(sessions[owner]));
    await impl.close(handle, context());
  };
  for (const [owner, key] of Object.entries(input.keys)) {
    // oxlint-disable-next-line no-await-in-loop -- one key at a time, so a failure names it.
    await compare(owner, key);
  }
});

await check("with a second host for the Identity Server, a device is read from both", async () => {
  const handle = await open(input.keys.application as string, { identityServerHost: "localhost" });
  const { rows } = await read(handle, { read: "device", application: "app1", device: "otaa-1" });
  equal(rows[0]?.network_state, "registered");
  await impl.close(handle, context());
});

await check("the key with every right is given every secret, and the package answers none", async () => {
  const handle = sessions.everything;
  await source(handle, ["app1", "otaa-1"], "device");
  await source(handle, ["app1", "abp-2"], "device");
  await source(handle, ["Gateways", "gw1"], "gateway");
  for (const request of [
    { read: "device", application: "app1", device: "abp-2" },
    { read: "uplinks", application: "app1", device: "abp-2" },
    { read: "gateway", gateway: "gw1" },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names it.
    await read(handle, request);
  }
});

await check(`no secret in anything that was answered or refused (${seen.length} answers)`, async () => {
  const everything = seen.join("\n");
  const found = input.secrets.filter((secret) => everything.includes(secret));
  equal(found.length, 0);
});

await check("no read moved a device of app1, its downlink counter, an application or a gateway", async () => {
  equal(await serverState(), before);
});

for (const handle of Object.values(sessions)) {
  // oxlint-disable-next-line no-await-in-loop -- closed one after another.
  await impl.close(handle, context());
}
console.log(`${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
