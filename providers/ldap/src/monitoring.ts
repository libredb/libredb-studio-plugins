/** Health, and the overview that the server's own figures fill where this sign-in may read them. */
import type { DatabaseOverview, HealthInfo } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { LdapError } from "./errors";
import { EVERY_ENTRY } from "./filter";
import type { Entry } from "./messages";
import { quoted } from "./refusals";
import { readRoot, type Root, textsOf } from "./root";
import { type Found, readFew } from "./search";
import { timeOf } from "./values";

/** 389 Directory Server has its figures at this name, and does not name it in the server's own entry. */
const DS389 = /^389-Directory\//;
const DS389_MONITOR = "cn=monitor";

const monitorOf = ({ monitor, vendorVersion }: Root): string | undefined =>
  monitor ?? (vendorVersion !== undefined && DS389.test(vendorVersion) ? DS389_MONITOR : undefined);

/** The figures of the server: of one entry, or of all below it. Empty where this sign-in may not read them. */
async function readMonitor(reader: Reader, root: Root, scope: "base" | "sub"): Promise<Found["entries"]> {
  const base = monitorOf(root);
  if (base === undefined) return [];
  try {
    return (await readFew(reader, { base, scope, filter: EVERY_ENTRY.bytes, attributes: ["*", "+"] })).entries;
  } catch (error) {
    // A refusal of the server is an answer; a connection that failed is none.
    if (error instanceof LdapError && error.facts.code !== undefined) return [];
    throw error;
  }
}

/** Whether the server has figures and keeps them from this sign-in. */
export async function hidesFigures(reader: Reader, root: Root): Promise<boolean> {
  return monitorOf(root) !== undefined && (await readMonitor(reader, root, "base")).length === 0;
}

/** What the server is, as far as it tells this sign-in. */
function versionOf(root: Root, monitor: Entry | undefined): string | undefined {
  const { vendor, vendorVersion } = root;
  if (vendorVersion !== undefined) return DS389.test(vendorVersion) ? vendorVersion.split(" ", 1)[0] : vendorVersion;
  return textsOf(monitor, "monitoredInfo")[0]?.split(" (", 1)[0] ?? vendor;
}

/** One round trip for the server's own entry, in milliseconds. */
async function roundTrip(reader: Reader): Promise<number> {
  const started = performance.now();
  await readRoot(reader);
  return Math.round(performance.now() - started);
}

export async function readHealth(reader: Reader, root: Root): Promise<HealthInfo> {
  const roundTripMs = await roundTrip(reader);
  const [monitor] = root.vendorVersion === undefined ? await readMonitor(reader, root, "base") : [];
  const version = versionOf(root, monitor);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "LDAP" : quoted(version, reader.options),
    roundTripMs,
  };
}

const numberOf = (text: string | undefined): number | undefined =>
  text !== undefined && /^[0-9]{1,15}$/.test(text) ? Number(text) : undefined;

interface Figures {
  readonly uptimeSeconds?: number | undefined;
  readonly connections?: number | undefined;
  readonly connectionsInAll?: number | undefined;
  readonly operations?: number | undefined;
  readonly entriesSent?: number | undefined;
}

/** The figures of 389 Directory Server, which are attributes of one entry. */
function figuresOfOne(entry: Entry): Figures {
  const first = (name: string): string | undefined => textsOf(entry, name)[0];
  const at = (name: string): number | undefined => {
    const text = first(name);
    const time = text === undefined ? undefined : timeOf("currentTime", [Buffer.from(text)]);
    return time === undefined ? undefined : Date.parse(time);
  };
  // Both are the server's own times, so its clock may differ from this one.
  const [started, now] = [at("starttime"), at("currenttime")];
  return {
    uptimeSeconds: started === undefined || now === undefined ? undefined : Math.round((now - started) / 1_000),
    connections: numberOf(first("currentconnections")),
    connectionsInAll: numberOf(first("totalconnections")),
    operations: numberOf(first("opscompleted")),
    entriesSent: numberOf(first("entriessent")),
  };
}

/** The figures of OpenLDAP, each of them an entry. Each is found by its whole name, since some end alike. */
function figuresOfMany(entries: readonly Entry[], base: string): Figures {
  const byName = new Map(entries.map((entry) => [entry.dn.toLowerCase(), entry]));
  const figure = (names: string, attribute: string): number | undefined =>
    numberOf(textsOf(byName.get(`${names},${base}`.toLowerCase()), attribute)[0]);
  return {
    uptimeSeconds: figure("cn=Uptime,cn=Time", "monitoredInfo"),
    connections: figure("cn=Current,cn=Connections", "monitorCounter"),
    connectionsInAll: figure("cn=Total,cn=Connections", "monitorCounter"),
    operations: figure("cn=Operations", "monitorOpCompleted"),
    entriesSent: figure("cn=Entries,cn=Statistics", "monitorCounter"),
  };
}

function inWords(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const [days, hours] = [Math.floor(minutes / 1_440), Math.floor((minutes % 1_440) / 60)];
  return `${days === 0 ? "" : `${days}d `}${hours}h ${minutes % 60}m`;
}

type Metric = NonNullable<DatabaseOverview["metrics"]>[number];

export async function readOverview(reader: Reader, root: Root): Promise<DatabaseOverview> {
  const roundTripMs = await roundTrip(reader);
  const base = monitorOf(root);
  const isOne = root.monitor === undefined;
  const entries = await readMonitor(reader, root, isOne ? "base" : "sub");
  const top = entries.find(({ dn }) => dn.toLowerCase() === base?.toLowerCase()) ?? (isOne ? entries[0] : undefined);
  const figures = isOne ? (top === undefined ? {} : figuresOfOne(top)) : figuresOfMany(entries, base ?? "");
  const { uptimeSeconds, connections, connectionsInAll, operations, entriesSent } = figures;
  const version = versionOf(root, top);
  const host = root.hostName === undefined ? undefined : quoted(root.hostName, reader.options, 256);
  const metrics: readonly (readonly [
    id: string,
    label: string,
    value: Metric["value"] | undefined,
    unit?: Metric["unit"],
  ])[] = [
    ["round-trip", "Round trip", roundTripMs, "milliseconds"],
    ["connections", "Connections", connections],
    ["connections-in-all", "Connections since the start", connectionsInAll],
    ["operations", "Operations done", operations],
    ["entries-sent", "Entries sent", entriesSent],
    ["contexts", "Naming contexts", root.contexts.length],
    ["host", "Domain controller", host],
  ];
  return {
    version: version === undefined ? "unknown" : quoted(version, reader.options),
    uptime: uptimeSeconds === undefined || uptimeSeconds < 0 ? "N/A" : inWords(uptimeSeconds),
    ...(connections === undefined ? {} : { activeConnections: connections }),
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: root.contexts.length,
    indexCount: 0,
    metrics: metrics.flatMap(([id, label, value, unit]) =>
      value === undefined ? [] : [{ id, label, value, ...(unit === undefined ? {} : { unit }) }],
    ),
  };
}
