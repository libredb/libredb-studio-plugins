/**
 * Runs the served record against Thanos, Grafana Mimir and Cortex, the builds the manifest names as tested, one after
 * the other: the open, the health, the panels, every count, list, column and source, queries, both agent sessions, and
 * for Mimir and Cortex the tenants and path prefixes that do not fit. It stops at the first answer that is not the one
 * the manifest's notes and docs/prometheus.md state. From providers/prometheus:
 *
 *   bun run live:relatives [thanos|mimir|cortex]...
 *
 * It starts each server from tests/fixtures/docker/compose.yml with the Prometheus that feeds it, runs the checks under
 * Bun and then under Node through `bun build --target=node`, and takes the containers away with their volumes. The
 * ports are 10902, 18083 and 18084, on 127.0.0.1.
 *
 * Every request the package sends is recorded on its way and checked: its path is one of `PATHS` behind the prefix of
 * the connection, it is a GET, or the POST of a query, and the tenant is on it exactly where the connection has one.
 * The rules of Mimir are written by this script, with `fetch` and never through the package, since Mimir takes rules
 * through its own API alone.
 *
 * Run by hand, never by the package's test run, which runs no file under tests/live/.
 */
// oxlint-disable no-await-in-loop -- each read runs after the one before, on purpose: one server answers one at a time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { KindCount } from "@libredb/provider-sdk/calls";
import { createTextTransport, type TextRequestInParts } from "@libredb/provider-sdk/net";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { PATHS } from "../../src/http-transport";
import type { TransportFactory } from "../../src/send";
import {
  AGENT_OPERATIONS,
  AGENT_STATEMENTS,
  type Opening,
  type ServedProvider,
  servedProvider,
} from "../helpers/served";

interface Relative {
  readonly port: number;
  readonly ready: string;
  /** What the connection form takes beside the host and the port. */
  readonly fields: Readonly<Record<string, string>>;
}

const TENANT = "team-a";
const PREFIX = "/prometheus";
const RELATIVES: Readonly<Record<string, Relative>> = {
  thanos: { port: 10902, ready: "/-/ready", fields: {} },
  mimir: { port: 18083, ready: "/ready", fields: { apiPath: PREFIX, tenant: TENANT } },
  cortex: { port: 18084, ready: "/ready", fields: { apiPath: PREFIX, tenant: TENANT } },
};

const KINDS = manifest.engines[0].objects.objectKinds.map((kind) => kind.id);
const BUDGET = { maxResultRows: 200, maxResultBytes: 1_000_000, statementTimeoutMs: 10_000 };
const MIMIR_RULES = `name: studio
interval: 5s
rules:
  - record: studio:up:count
    expr: count(up)
  - alert: StudioAlwaysFiring
    expr: vector(1)
    labels:
      severity: info
`;

const notServed = (address: string) => `The server does not serve ${address}: it answered HTTP 404.`;
const TENANT_MISSING = "This server asks for a tenant: write it in Tenant.";
const TENANT_REFUSED =
  "The server refused the tenant. Check Tenant: several joined with | need a server that allows them.";
const PREFIX_ADVICE = "Where the API stands under a path, such as /prometheus, write it in Path prefix.";
const NO_API = `No Prometheus API answers at this address: the server answered HTTP 404. ${PREFIX_ADVICE}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function relativeOf(name: string): Relative {
  const relative = RELATIVES[name];
  if (relative === undefined) throw new Error(`"${name}" is none of ${Object.keys(RELATIVES).join(", ")}`);
  return relative;
}

// ============================================================================
// The checks of one server
// ============================================================================

/** The SDK's own text transport, every request held to the connection's prefix and tenant before it is sent. */
function checkedTransport(prefix: string, tenant: string | undefined, sent: string[]): TransportFactory {
  const addresses = new Set<string>(Object.values(PATHS).map((address) => `${prefix}${address}`));
  return (options) => {
    const real = createTextTransport(options);
    assert.equal(options.headers?.["x-scope-orgid"], tenant);
    const check = (request: TextRequestInParts) => {
      const { pathname } = new URL(request.url);
      assert.ok(addresses.has(pathname), `the package sent a request to ${pathname}`);
      assert.equal(request.method, pathname === `${prefix}${PATHS.QUERY}` ? "POST" : "GET");
      sent.push(pathname);
    };
    return {
      request(request) {
        check(request);
        return real.request(request);
      },
      requestInParts(request) {
        check(request);
        return real.requestInParts(request);
      },
      close: () => real.close(),
    };
  };
}

async function open(
  relative: Relative,
  sent: string[],
  fields: Readonly<Record<string, string>> = relative.fields,
  policy?: Opening["policy"],
): Promise<ServedProvider> {
  const prefix = (fields.apiPath ?? "").replace(/\/$/, "");
  const provider = servedProvider(
    { connection: { host: "127.0.0.1", port: relative.port, ...fields }, ...(policy === undefined ? {} : { policy }) },
    checkedTransport(prefix, fields.tenant, sent),
  );
  await provider.connect();
  return provider;
}

async function refusal(read: Promise<unknown>): Promise<string> {
  try {
    await read;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the read was answered, and a refusal was expected");
}

/** What each count is expected to be: a number, at least 1 where null stands, or the address not served. */
type Expected = Readonly<Record<string, number | string | null>>;

function checkCounts(counts: Readonly<Record<string, KindCount>>, expected: Expected): void {
  assert.deepEqual(Object.keys(counts), KINDS);
  for (const kind of KINDS) {
    const count = counts[kind];
    const wanted = expected[kind];
    if (typeof wanted === "string") assert.deepEqual(count, { unavailable: notServed(wanted) });
    else if (wanted === null) assert.ok(count !== undefined && "count" in count && count.count > 0, kind);
    else assert.deepEqual(count, { count: wanted });
  }
}

async function checkObjects(provider: ServedProvider, counts: Readonly<Record<string, KindCount>>): Promise<void> {
  for (const kind of KINDS) {
    const count = counts[kind];
    if (count === undefined || !("count" in count)) {
      assert.match(await refusal(provider.listObjects([], kind)), /^The server does not serve /);
      continue;
    }
    const objects = await provider.listObjects([], kind);
    assert.equal(objects.length, count.count, kind);
    for (const object of kind === "metric" ? objects.filter(({ name }) => name === "up") : objects) {
      const detail = await provider.describeObject(object.path, kind);
      const source = await provider.readObjectSource(object.path, kind);
      const names = detail.columns.map((column) => column.name);
      if (kind === "metric") assert.deepEqual([names[0], ...names.slice(-2)], ["__name__", "timestamp", "value"]);
      console.log(
        `  ${kind} ${object.name}: columns [${names.join(", ")}], ${JSON.stringify(source.parts).slice(0, 400)}`,
      );
    }
  }
  const many = await provider.describeObjects([], "metric");
  assert.ok(many.details.some((detail) => detail.path[0] === "up"));
}

/** Each panel, and its answer where the server has one or the address it says is not served. */
async function checkPanels(provider: ServedProvider, name: string): Promise<void> {
  if (name !== "thanos") {
    assert.match(
      await refusal(provider.getOverview()),
      /^The server does not serve \/api\/v1\/status\/\w+: it answered HTTP 404\.$/,
    );
    assert.equal(await refusal(provider.getTableStats()), notServed(PATHS.TSDB));
    assert.match(
      await refusal(provider.getStorageStats()),
      /^The server does not serve \/api\/v1\/status\/(tsdb|runtimeinfo): /,
    );
    return;
  }
  const overview = await provider.getOverview();
  const [counted] = (await provider.query('count(count by (__name__)({__name__!=""}))')).rows;
  assert.deepEqual([overview.version, overview.uptime, overview.maxConnections], ["0.42.5", "N/A", 0]);
  assert.equal(overview.tableCount, counted?.value);
  assert.ok((await provider.getTableStats()).length > 0);
  const [storage] = await provider.getStorageStats();
  assert.match(storage?.name ?? "", /^Head block: [\d,]+ series$/);
  assert.match(storage?.location ?? "", /^\S+Z to \S+Z$/);
  console.log(`  overview ${JSON.stringify(overview)}, storage ${JSON.stringify(storage)}`);
}

async function checkQueries(provider: ServedProvider): Promise<void> {
  assert.equal((await provider.query("up")).rowCount, 2);
  assert.equal((await provider.query("count(up)")).rows[0]?.value, 2);
  assert.ok((await provider.query("up[30s]")).rowCount > 0);
  const syntax = await refusal(provider.query("sum(up) by"));
  assert.match(syntax, /parse error/);
  console.log(`  a syntax error: ${syntax}`);
}

async function checkAgents(relative: Relative, name: string, sent: string[], expected: Expected): Promise<void> {
  for (const policy of [AGENT_STATEMENTS, AGENT_OPERATIONS]) {
    const agent = await open(relative, sent, relative.fields, policy);
    await agent.getHealth();
    checkCounts(await agent.countObjects([]), expected);
    if (name === "thanos") {
      assert.ok((await agent.getTableStats()).length > 0);
      assert.equal((await agent.getStorageStats()).length, 1);
      assert.match(await refusal(agent.getOverview()), /Agent mode does not read the server's command-line flags/);
    } else {
      assert.equal(await refusal(agent.getTableStats()), notServed(PATHS.TSDB));
      await refusal(agent.getStorageStats());
    }
    const read = agent.queryReadOnly("count(up)", BUDGET);
    if (policy === AGENT_STATEMENTS) assert.equal((await read).rows[0]?.value, 2);
    else console.log(`  an agent without statements: ${await refusal(read)}`);
    await agent.disconnect();
  }
}

/** The tenants and the prefixes that do not fit, of a server with both. */
async function checkMisfits(relative: Relative, name: string, sent: string[]): Promise<void> {
  const { tenant: _tenant, ...noTenant } = relative.fields;
  const { apiPath: _apiPath, ...noPrefix } = relative.fields;
  // Mimir tells its build information to everybody, and at its root too, so there the open holds and the health says it.
  const opens = name === "mimir";
  const said = async (fields: Readonly<Record<string, string>>, atTheOpen: boolean): Promise<string> => {
    if (atTheOpen) return refusal(open(relative, sent, fields));
    const provider = await open(relative, sent, fields);
    const message = await refusal(provider.getHealth());
    await provider.disconnect();
    return message;
  };
  assert.equal(await said(noTenant, !opens), TENANT_MISSING);
  assert.equal(await said({ ...relative.fields, tenant: `${TENANT}|nobody` }, !opens), TENANT_REFUSED);
  assert.equal(await said(noPrefix, !opens), NO_API);
  assert.equal(await said({ ...relative.fields, apiPath: "/prom" }, true), NO_API);
  if (opens) {
    const astray = await open(relative, sent, noPrefix);
    assert.deepEqual((await astray.countObjects([])).metric, {
      unavailable: `${notServed(PATHS.METRIC_NAMES)} ${PREFIX_ADVICE}`,
    });
    assert.equal(await refusal(astray.query("up")), `${notServed(PATHS.QUERY)} ${PREFIX_ADVICE}`);
    await astray.disconnect();
  }

  const slashed = await open(relative, sent, { ...relative.fields, apiPath: `${PREFIX}/` });
  await slashed.getHealth();
  await slashed.disconnect();
  // A tenant the server does not know is no error there: nothing is found under it.
  const unknown = await open(relative, sent, { ...relative.fields, tenant: "nobody" });
  await unknown.getHealth();
  checkCounts(await unknown.countObjects([]), {
    metric: 0,
    rule_group: 0,
    recording_rule: 0,
    alerting_rule: 0,
    scrape_pool: PATHS.SCRAPE_POOLS,
    target: PATHS.TARGETS,
  });
  assert.equal((await unknown.query("up")).rowCount, 0);
  await unknown.disconnect();
}

async function check(name: string): Promise<void> {
  const relative = relativeOf(name);
  const sent: string[] = [];
  const expected: Expected = {
    metric: null,
    rule_group: 1,
    recording_rule: 1,
    alerting_rule: 1,
    scrape_pool: PATHS.SCRAPE_POOLS,
    target: name === "thanos" ? 2 : PATHS.TARGETS,
  };
  const provider = await open(relative, sent);
  console.log(`  health ${JSON.stringify(await provider.getHealth())}`);
  await checkPanels(provider, name);
  const counts = await provider.countObjects([]);
  console.log(`  counts ${JSON.stringify(counts)}`);
  checkCounts(counts, expected);
  await checkObjects(provider, counts);
  await checkQueries(provider);
  await provider.disconnect();
  await checkAgents(relative, name, sent, expected);
  if (name !== "thanos") await checkMisfits(relative, name, sent);
  console.log(`  ${sent.length} requests, to ${[...new Set(sent)].sort().join(", ")}`);
}

// ============================================================================
// The servers
// ============================================================================

const PROJECT = "libredb-prometheus-relatives";
const COMPOSE = [
  "compose",
  "--progress",
  "quiet",
  "-p",
  PROJECT,
  "-f",
  path.join(import.meta.dirname, "../fixtures/docker/compose.yml"),
];

function docker(...args: string[]): void {
  execFileSync("docker", [...COMPOSE, "--profile", "compat", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

/** Waits until `holds` answers true, a request that fails counting as false; `what` names it where it never does. */
async function until(what: string, seconds: number, holds: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await holds().catch(() => false)) return;
    await sleep(1000);
  }
  throw new Error(`${what} did not come within ${seconds} s`);
}

async function start(name: string): Promise<void> {
  const { port, ready, fields } = relativeOf(name);
  docker("up", "-d", "--quiet-pull", name);
  const origin = `http://127.0.0.1:${port}`;
  const api = `${origin}${fields.apiPath ?? ""}`;
  const headers: Record<string, string> = fields.tenant === undefined ? {} : { "x-scope-orgid": fields.tenant };
  const ask = async (address: string) => (await fetch(`${api}${address}`, { headers })).text();
  await until(`${name}'s ${ready}`, 90, async () => (await fetch(`${origin}${ready}`)).ok);
  if (name === "mimir") {
    const answer = await fetch(`${api}/config/v1/rules/studio`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/yaml" },
      body: MIMIR_RULES,
    });
    assert.equal(answer.status, 202);
  }
  await until(`${name}'s two targets`, 60, async () => (await ask("/api/v1/query?query=count(up)")).includes('"2"'));
  // Both rules were evaluated, and the recording rule's own metric is there.
  await until(`${name}'s rules`, 60, async () => {
    const evaluated = (await ask("/api/v1/rules")).split('"health":"ok"').length - 1;
    return evaluated === 2 && (await ask("/api/v1/query?query=studio:up:count")).includes('"2"');
  });
}

async function run(names: readonly string[]): Promise<void> {
  const script = path.join(import.meta.dirname, "prometheus-relatives.ts");
  const built = mkdtempSync(path.join(tmpdir(), "prometheus-relatives-"));
  const bundle = path.join(built, "checks.mjs");
  try {
    execFileSync(process.execPath, ["build", script, "--target=node", `--outfile=${bundle}`], { stdio: "ignore" });
    for (const name of names) {
      relativeOf(name);
      try {
        await start(name);
        for (const [runtime, file] of [[process.execPath, script] as const, ["node", bundle] as const]) {
          console.log(`${name} under ${path.basename(runtime)}`);
          execFileSync(runtime, [file, "--check", name], { stdio: "inherit" });
        }
      } finally {
        docker("down", "-v", "--remove-orphans");
      }
    }
  } finally {
    rmSync(built, { recursive: true, force: true });
  }
  console.log(`ok: ${names.join(", ")}`);
}

const [flag, ...rest] = process.argv.slice(2);
if (flag === "--check") await check(rest[0] ?? "");
else await run(flag === undefined ? Object.keys(RELATIVES) : [flag, ...rest]);
