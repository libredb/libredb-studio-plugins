/**
 * Writes the fixtures the package's tests replay: the servers' answers to requests of the package's own table, and
 * their refusals, each as the text the server sent.
 *
 * The times are the run's, so the seed's moment is written beside them, and a fake server moves a request to it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApiRequest, targetOf } from "../../src/routes";
import { isoNanos } from "../../src/times";
import type { Seeded } from "./seed";
import { type Servers, tenantHeaders, VERSIONS } from "./stack";

interface Asked extends ApiRequest {
  readonly where?: "main" | "tight" | "gate";
  readonly base?: string;
  readonly tenant?: string;
}

async function answered(servers: Servers, { where = "main", base = "", tenant, ...request }: Asked): Promise<object> {
  const { method, path, params } = targetOf(request, 30_000);
  const response = await fetch(`http://127.0.0.1:${servers[where]}${base}${path}`, {
    method,
    headers: {
      ...tenantHeaders(tenant),
      ...(where === "gate" ? { authorization: `Basic ${btoa(`${servers.user}:wrong`)}` } : {}),
    },
    ...(method === "POST" ? { body: new URLSearchParams(params) } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  const partial = response.headers.get("vl-partial-response");
  return {
    route: request.route,
    params: request.params ?? {},
    status: response.status,
    type: response.headers.get("content-type"),
    ...(partial === null ? {} : { partial }),
    body: await response.text(),
  };
}

export async function capture(servers: Servers, { now }: Seeded): Promise<void> {
  const second = BigInt(1_000_000_000);
  const end = BigInt(now) + second;
  const range = (seconds: number) => ({ start: isoNanos(end - BigInt(seconds) * second), end: isoNanos(end) });
  const [hour, day] = [range(3_600), range(86_400)];
  const isOldest = servers.version === VERSIONS[0];
  const order = isOldest ? "(_time desc, _stream_id)" : "(_time) desc";
  const lines = (query: string, limit: number): Asked => ({
    route: "query",
    params: { query: `${query}\n| sort by ${order} limit ${limit}`, ...hour },
    answers: "lines",
  });
  const rows = (query: string, limit: number): Asked => ({
    route: "query",
    params: { query: `${query}\n| drop_empty_fields | limit ${limit}`, ...hour },
    answers: "rows",
  });
  const shop = '{app="shop"}';
  const answers: Record<string, Asked> = {
    "stream fields": { route: "fields", params: { query: "*", ...day } },
    "stream fields beside app": { route: "fields", params: { query: '{app!=""}', ...day } },
    "values of app": { route: "values", params: { query: "*", field: "app", limit: "10001", ...day } },
    "values of a field nobody has": { route: "values", params: { query: "*", field: "none", limit: "10001", ...day } },
    "fields of shop": { route: "lineFields", params: { query: shop, ...day } },
    "fields of nothing": { route: "lineFields", params: { query: '{app="none"}', ...day } },
    "streams of burst": { route: "streams", params: { query: '{app="burst"}', limit: "201", ...day } },
    "fields of burst": { route: "lineFields", params: { query: '{app="burst"}', ...day } },
    counts: { route: "query", params: { query: "* | count() lines, count_uniq(_stream_id) streams", ...day } },
    version: { route: "buildInfo" },
    "a tenant nobody has": { route: "fields", params: { query: "*", ...day }, tenant: "404" },
    "lines of shop": lines(shop, 3),
    "lines of clash": lines('{app="clash"}', 3),
    "lines of twins": lines('{app="twins"}', 20),
    "odd lines": lines('{app="odd"} -"xxxxxxxxxx"*', 20),
    "no line": lines('{app="none"}', 3),
    "rows by level": rows(`${shop} | stats by (level) count() lines`, 10_001),
    "a number that is none": rows("* | stats count() lines, avg(none) mean", 10_001),
    "a range of its own": { route: "timeRange", params: { query: `_time:1h ${shop} | stats count() lines` } },
    "a table over time": {
      route: "steps",
      params: { query: '{env="prod"} | stats by (app) count() lines', ...hour, step: "600000ms" },
    },
  };
  const refusals: Record<string, Asked> = {
    "a mistake": lines("{app=", 3),
    "a pipe that is not whole": rows(`${shop} | stats by`, 10_001),
    // The older version takes a query of any length.
    ...(isOldest ? {} : { "a query that is too long": lines(`${shop} "${"x".repeat(16_384)}"`, 3) }),
    "a day where two hours are allowed": { route: "fields", params: { query: "*", ...day }, where: "tight" },
    "a table over time without one": { route: "steps", params: { query: shop, ...hour, step: "60000ms" } },
    "another path": { ...lines(shop, 3), base: "/nosuch" },
    "a wrong sign-in at the gateway": { ...lines(shop, 3), where: "gate", base: "/logs" },
  };
  const directory = join(import.meta.dir, "..", "fixtures", `victorialogs-${servers.version}`);
  mkdirSync(directory, { recursive: true });
  for (const [name, requests] of Object.entries({ answers, refusals })) {
    const written: Record<string, object> = {};
    for (const [what, request] of Object.entries(requests)) {
      const { where, tenant = where === undefined ? "7" : "0" } = request;
      // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order of the file.
      written[what] = await answered(servers, { ...request, tenant });
    }
    writeFileSync(join(directory, `${name}.json`), `${JSON.stringify({ now, ...written }, null, 2)}\n`);
  }
}
