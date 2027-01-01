/**
 * Writes the fixtures the package's tests replay: the servers' answers to requests of the package's own table, and
 * their refusals, each as the text the server sent without the figures of its own work.
 *
 * The times are the run's, so the seed's moment is written beside them, and a fake server moves a request to it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApiRequest, targetOf } from "../../src/routes";
import type { Seeded } from "./seed";
import type { Servers } from "./stack";

type Where = "main" | "tight" | "gate";
interface Asked extends ApiRequest {
  readonly where?: Where;
  readonly tenant?: string;
}

/** The answer as text, without the server's statistics of the request. */
function plain(text: string): string {
  if (!text.startsWith("{")) return text;
  return JSON.stringify(JSON.parse(text, (key, value: unknown) => (key === "stats" ? undefined : value)));
}

async function answered(servers: Servers, { where = "main", tenant, ...request }: Asked): Promise<object> {
  const { path, params } = targetOf(request);
  const base = where === "gate" ? "/logs" : "";
  const url = `http://127.0.0.1:${servers[where]}${base}${path}?${params}`;
  const response = await fetch(url, {
    headers: {
      ...(tenant === undefined ? {} : { "x-scope-orgid": tenant }),
      ...(where === "gate" ? { authorization: `Basic ${btoa(`${servers.user}:wrong`)}` } : {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  const { route, label } = request;
  return {
    route,
    ...(label === undefined ? {} : { label }),
    params: request.params ?? {},
    status: response.status,
    type: response.headers.get("content-type"),
    body: plain(await response.text()),
  };
}

export async function capture(servers: Servers, { now }: Seeded): Promise<void> {
  const second = BigInt(1_000_000_000);
  const end = BigInt(now) + second;
  const range = (seconds: bigint) => ({ start: String(end - seconds * second), end: String(end) });
  const [hour, day] = [range(BigInt(3_600)), range(BigInt(86_400))];
  const lines = (query: string, limit: number, more: object = {}): Asked => ({
    route: "queryRange",
    params: { query, ...hour, limit: String(limit), direction: "backward", ...more },
  });
  const shop = '{app="shop"}';
  const answers: Record<string, Asked> = {
    "labels of an hour": { route: "labels", params: hour },
    "labels of a day": { route: "labels", params: day },
    "labels of a value": { route: "labels", params: { ...day, query: shop } },
    "values of app": { route: "labelValues", label: "app", params: day },
    "values of a label nobody has": { route: "labelValues", label: "none", params: day },
    "streams of burst": { route: "series", params: { "match[]": '{app="burst"}', ...day } },
    "fields of shop": { route: "detectedFields", params: { query: shop, ...day } },
    "fields of nothing": { route: "detectedFields", params: { query: '{app="none"}', ...day } },
    "count of values": { route: "detectedLabels", params: day },
    version: { route: "buildInfo" },
    "a tenant nobody has": { route: "labels", params: hour, tenant: "nobody" },
    "lines of shop": lines(`${shop} | json`, 3),
    "lines of clash": lines('{app="clash"} | json', 3),
    "lines of twins": lines('{app="twins"}', 20),
    "odd lines": lines('{app="odd"} != "xxxxxxxxxx"', 20),
    "lines of two tenants": { ...lines('{app=~"ledger|twins"}', 20), tenant: "shop|bank" },
    "no line": lines('{app="none"}', 3),
    "an instant": {
      route: "query",
      params: { query: `sum by (level) (count_over_time(${shop} | json [5m]))`, time: now },
    },
    "an instant that is no number": { route: "query", params: { query: "vector(1) / 0", time: now } },
    "a number": { route: "query", params: { query: "1 + 1", time: now } },
    "a range": {
      route: "queryRange",
      params: { query: 'sum by (app) (count_over_time({env="prod"}[5m]))', ...hour, step: "600" },
    },
  };
  // What is asked for again: the lines in front of the last one of three.
  const third = BigInt(now) - BigInt(3) * second;
  if (servers.version === "3.0.0") {
    answers["lines of shop up to the third"] = lines(`${shop} | json`, 6, { start: String(third + BigInt(1)) });
  }
  if (servers.version !== "3.0.0") answers.limits = { route: "limits" };
  const refusals: Record<string, Asked> = {
    "no tenant": { ...lines(shop, 3), tenant: "" },
    "a mistake": lines("{app=shop}", 3),
    "no matcher": lines("{}", 3),
    "too many lines": lines(shop, 5_001),
    "a range that is too long": {
      ...lines(shop, 3),
      params: { ...lines(shop, 3).params, ...range(BigInt(4_000_000)) },
    },
    "a day where two hours are allowed": { route: "labels", params: day, where: "tight" },
    "too many lines where few are allowed": { ...lines('{app="a"}', 201), where: "tight" },
    "too many series": {
      route: "query",
      params: { query: 'sum by (n) (count_over_time({app="a"}[5m]))', time: now },
      where: "tight",
    },
    "a label that has to be named": { ...lines('{n="1"}', 3), where: "tight" },
    "an interval that is too long": {
      route: "query",
      params: { query: 'count_over_time({app="a"}[1h])', time: now },
      where: "tight",
    },
    "a step that is too small": {
      route: "queryRange",
      params: { query: `sum(rate(${shop}[5m]))`, ...hour, step: "0.1" },
    },
    "a line that is no JSON": {
      route: "query",
      params: { query: 'count_over_time({app="odd"} | json [1h])', time: now },
    },
    "a wrong sign-in at the gateway": { ...lines(shop, 3), where: "gate" },
  };
  const directory = join(import.meta.dir, "..", "fixtures", `loki-${servers.version}`);
  mkdirSync(directory, { recursive: true });
  for (const [name, requests] of Object.entries({ answers, refusals })) {
    const written: Record<string, object> = {};
    for (const [what, request] of Object.entries(requests)) {
      const { where, tenant = where === undefined ? "shop" : undefined } = request;
      // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order of the file.
      written[what] = await answered(servers, { ...request, ...(tenant ? { tenant } : { tenant: undefined }) });
    }
    writeFileSync(join(directory, `${name}.json`), `${JSON.stringify({ now, ...written }, null, 2)}\n`);
  }
}
