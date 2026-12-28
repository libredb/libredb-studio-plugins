/**
 * The live check: the package against a real ChirpStack 4.20.2 it starts, seeds and removes, under Bun through the
 * served record and under Node.js through the built bundle.
 *
 *   bun run live:chirpstack              (from providers/chirpstack; needs Docker, node and openssl)
 *   bun run live:chirpstack --capture    also rewrites tests/fixtures/chirpstack-4.20.2/answers.json
 *
 * It checks what a test over captured answers cannot: that each kind of key opens as the server lets it, that a
 * read-only key does read device keys through the API while no surface of the package shows one, that ChirpStack's own
 * log names no method outside the package's table, and that the API answers through a TLS proxy. The runner never
 * collects it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectionFieldValues, TlsSettings } from "@libredb/provider-sdk/calls";
import { buildPackage } from "../../build-steps.mjs";
import { CHIRPSTACK_READ_METHODS } from "../../src/methods";
import { readUnderNode } from "../helpers/node-child";
import { openRecord, refusalOf, type Served } from "../helpers/session";
import { captureAnswers } from "./capture";
import { fixtureClient } from "./fixture-client";
import { type Seed, seedChirpstack } from "./seed";
import { type Stack, startStack } from "./stack";

let failed = 0;
function check(what: string, holds: boolean, detail: unknown = ""): void {
  if (!holds) failed++;
  console.log(`${holds ? "ok  " : "FAIL"}  ${what}${holds ? "" : `: ${JSON.stringify(detail)}`}`);
}

const readsOf = ({ ids }: Seed): readonly object[] => {
  const { application, device, gateway } = ids;
  return [
    { read: "applications" },
    { read: "gateways" },
    { read: "deviceProfiles" },
    { read: "deviceProfiles", shared: true },
    { read: "devices", application },
    { read: "devices", application, search: "quiet", limit: 1 },
    { read: "multicastGroups", application },
    { read: "deviceMetrics", device },
    { read: "deviceMetrics", device, aggregation: "DAY" },
    { read: "deviceMetrics", device, aggregation: "MONTH" },
    { read: "linkMetrics", device },
    { read: "gatewayMetrics", gateway },
    { read: "queue", device },
    { read: "deviceEvents", device, seconds: 2 },
    { read: "deviceEvents", device: ids.joinedDevice.toUpperCase(), seconds: 2 },
    { read: "deviceEvents", device: ids.quietDevice, seconds: 1 },
    { read: "deviceFrames", device, seconds: 2 },
    { read: "gatewayFrames", gateway, seconds: 2 },
  ];
};

/** What was shown, each printed source read back: ChirpStack answers the members of a map in another order each time. */
function comparable(shown: readonly unknown[]): unknown {
  return JSON.parse(JSON.stringify(shown), (_name, value: { language?: string; text?: string } | null) =>
    value?.language === "json" && value.text !== undefined ? { ...value, text: JSON.parse(value.text) } : value,
  );
}

/** Browses the whole tree under the seed's tenant and every source in it, answering everything shown. */
async function browse(session: Served, tenant: string): Promise<{ shown: unknown[]; objects: string[] }> {
  const shown: unknown[] = [await session.health(), await session.overview()];
  const objects: string[] = [];
  const { containers } = await session.tree({ action: "containers", parent: [tenant] });
  const own = { path: [tenant], kinds: ["gateway", "device_profile"] };
  for (const { path: container, kinds = [] } of [own, ...containers]) {
    const { counts } = await session.tree({ action: "count", container });
    for (const kind of kinds) {
      const listed = await session.tree({ action: "list", container, kind });
      check(
        `${kind}: the count is the list's`,
        (counts[kind] as { count?: number }).count === listed.objects.length,
        counts,
      );
      for (const object of listed.objects) {
        objects.push(`${kind} ${object.name}${object.status === undefined ? "" : ` (${object.status.slice(0, 10)})`}`);
        shown.push(object, await session.source(object.path, kind));
      }
    }
  }
  return { shown, objects };
}

async function checkKeys(stack: Stack, { ids, keys }: Seed): Promise<void> {
  const open = async (
    password: string,
    database?: string,
    more: { host?: string; tls?: TlsSettings; port?: number } = {},
  ) => {
    const { host = "127.0.0.1", port = stack.api, tls } = more;
    const connection: ConnectionFieldValues = { host, port, password, ...(database === undefined ? {} : { database }) };
    const session = await openRecord({ connection, ...(tls === undefined ? {} : { tls }) });
    await session.close();
    return session.cautions.join();
  };
  check("a tenant's key opens with no caution", (await open(keys.tenant, ids.tenant)) === "");
  check("an admin key opens and is cautioned", (await open(keys.admin)) === "admin-key");
  check("a login token opens and is cautioned", (await open(keys.login, ids.tenant)) === "session-token");
  for (const [what, opening] of [
    ["a tenant's key without its Tenant ID", () => open(keys.tenant)],
    ["a tenant's key with another tenant's id", () => open(keys.tenant, ids.otherTenant)],
    ["a revoked key", () => open(keys.revoked, ids.tenant)],
  ] as const) {
    const refusal = await refusalOf(opening());
    check(`${what} is refused as authentication`, refusal.kind === "authentication", refusal);
  }
  const proxied = { host: "localhost", port: stack.tls };
  const verified = (caCert: string): TlsSettings => ({ mode: "verify-full", caCert });
  check(
    "TLS through the proxy opens",
    (await open(keys.tenant, ids.tenant, { ...proxied, tls: verified(stack.ca) })) === "",
  );
  for (const [what, more] of [
    ["a certificate of another CA", { ...proxied, tls: verified(stack.otherCa) }],
    ["no SSL mode against the TLS port", proxied],
    ["an SSL mode against ChirpStack's own port", { tls: { mode: "require" } as TlsSettings }],
  ] as const) {
    const refusal = await refusalOf(open(keys.tenant, ids.tenant, more));
    check(`${what} is refused as connection`, refusal.kind === "connection", refusal);
    console.log(`      ${refusal.message}`);
  }
}

async function checkUnknown(stack: Stack, { ids, keys }: Seed): Promise<void> {
  for (const [name, password, kind] of [
    ["a tenant's key", keys.tenant, "permission"],
    ["an admin key", keys.admin, "query"],
  ] as const) {
    const connection = { host: "127.0.0.1", port: stack.api, password, database: ids.tenant };
    const session = await openRecord({ connection });
    const refusal = await refusalOf(session.run({ read: "deviceEvents", device: ids.unknownDevice, seconds: 1 }));
    check(`an unknown device's events under ${name} are refused as ${kind}`, refusal.kind === kind, refusal);
    await session.close();
  }
}

async function checkReads(stack: Stack, seed: Seed): Promise<void> {
  const { ids, keys, secrets } = seed;
  const connection = { host: "127.0.0.1", port: stack.api, password: keys.tenant, database: ids.tenant };
  const session = await openRecord({ connection });
  const { shown, objects } = await browse(session, ids.tenant);
  const browsed = [...shown];
  for (const object of objects) console.log(`      ${object}`);
  check("the tree holds the seed's 9 objects", objects.length === 9, objects);

  const requests = readsOf(seed);
  const tables: (readonly object[])[] = [];
  for (const request of requests) {
    const { rows, warnings } = await session.run(request);
    tables.push(rows);
    shown.push(rows, warnings);
    console.log(`      ${JSON.stringify(request)}: ${rows.length} rows; ${warnings.join(" ")}`);
  }
  await session.close();
  const quiet = requests.findIndex((request) => (request as { device?: string }).device === ids.quietDevice);
  check(
    "every read but the quiet device's answers rows",
    tables.every((rows, index) => rows.length > 0 === (index !== quiet)),
    tables.map((rows) => rows.length),
  );
  const checkSecrets = (where: string, text: string) => {
    for (const [name, secret] of [...Object.entries(secrets), ...Object.entries(keys)])
      check(`no surface shows the seed's ${name} under ${where}`, !text.includes(secret));
  };
  checkSecrets("Bun", JSON.stringify(shown));

  const outdir = mkdtempSync(path.join(tmpdir(), "chirpstack-live-build-"));
  try {
    await buildPackage({ outdir, metafile: undefined });
    const node = await readUnderNode(outdir, { connection }, requests, ids.tenant);
    const loading = [node.bun, node.afterImport, node.afterOpen];
    check("the bundle ran under Node.js, its driver loaded at the open", loading.join() === ",false,true", loading);
    // A metric range ends at the time of its request, so its rows may move by an interval between the two runs, and
    // ChirpStack writes the members of a decoded object in another order each time it is asked.
    const differing = requests.filter((request, index) =>
      /Metrics/.test(JSON.stringify(request))
        ? node.tables[index]?.length === 0
        : !Bun.deepEquals(tables[index], node.tables[index]),
    );
    check("Node.js answers what Bun answered", differing.length === 0, differing);
    check(
      "Node.js shows the tree, the sources, health and the overview that Bun showed",
      Bun.deepEquals(comparable(node.shown), comparable(browsed)),
      node.shown,
    );
    checkSecrets("Node.js", JSON.stringify([node.shown, node.tables]));
    const proxied = { ...connection, host: "localhost", port: stack.tls };
    const overTls = (caCert: string) =>
      readUnderNode(outdir, { connection: proxied, tls: { mode: "verify-full", caCert } }, [
        { read: "deviceEvents", device: ids.device, seconds: 1 },
      ]);
    check("Node.js reads a stream through the TLS proxy", (await overTls(stack.ca)).tables[0]?.length !== 0);
    const refused = await overTls(stack.otherCa).then(String, String);
    check("Node.js refuses a certificate of another CA", refused.includes("Could not reach ChirpStack"), refused);
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

function checkLog(log: string): void {
  const called = new Set(
    Array.from(log.matchAll(/uri=\/api\.(\w+)\/(\w+)/g), ([, service, method]) => `${service}.${method}`),
  );
  const table: string[] = Object.entries(CHIRPSTACK_READ_METHODS).flatMap(([service, methods]) =>
    methods.map((method) => `${service}.${method}`),
  );
  const outside = [...called].filter((method) => !table.includes(method));
  const unused = table.filter((method) => !called.has(method));
  check(
    `ChirpStack's log names ${called.size} methods, each of the table`,
    called.size > 0 && outside.length === 0,
    outside,
  );
  check("and every method of the table was called", unused.length === 0, unused);
}

console.log(`Bun ${Bun.version}, ${new Date().toISOString()}`);
const stack = await startStack();
try {
  const client = fixtureClient(stack.api);
  const seed = await seedChirpstack(client, stack);
  const read = await client.outcome("DeviceService.GetKeys", { dev_eui: seed.ids.joinedDevice }, seed.keys.tenant);
  check(
    "ChirpStack itself hands a read-only key a device's root key",
    JSON.stringify(read).includes(seed.secrets.appKey),
    Object.keys(read),
  );
  if (process.argv.includes("--capture")) console.log(`captured ${await captureAnswers(client, seed)}`);
  client.close();
  // The log is read from here on, a second past the seed's last call, so it holds the package's calls alone.
  await Bun.sleep(1_000);
  const since = Date.now();
  await Bun.sleep(1_000);
  await checkKeys(stack, seed);
  await checkUnknown(stack, seed);
  await checkReads(stack, seed);
  checkLog(stack.log(since));
} finally {
  stack.stop();
}
console.log(failed === 0 ? "every check holds" : `${failed} checks failed`);
process.exitCode = failed === 0 ? 0 : 1;
