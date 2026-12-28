/**
 * The editor's read request: one JSON object naming one of thirteen reads and its members. The table below is the whole
 * grammar, and every read of it is a read. A text it does not hold is refused before anything is sent, with the members
 * the read takes.
 */
import { ChirpstackFailure } from "./errors";
import { readEui, readUuid } from "./identifiers";

export type ListName = "tenants" | "applications" | "gateways" | "deviceProfiles" | "devices" | "multicastGroups";
export type MetricsName = "deviceMetrics" | "linkMetrics" | "gatewayMetrics";
export type StreamName = "deviceEvents" | "deviceFrames" | "gatewayFrames";
export type Aggregation = "HOUR" | "DAY" | "MONTH";

export interface ListRequest {
  readonly read: ListName;
  readonly tenant?: string;
  readonly application?: string;
  readonly search?: string;
  /** Profiles shared by the whole server alone, or the tenant's own alone; both when absent. */
  readonly shared?: boolean;
  readonly limit: number;
  readonly offset: number;
}

export interface MetricsRequest {
  readonly read: MetricsName;
  /** The device's or the gateway's EUI-64. */
  readonly id: string;
  /** Epoch milliseconds. */
  readonly from: number;
  readonly to: number;
  readonly aggregation: Aggregation;
}

export interface QueueRequest {
  readonly read: "queue";
  readonly id: string;
}

export interface StreamRequest {
  readonly read: StreamName;
  readonly id: string;
  readonly seconds: number;
  readonly limit: number;
}

export type ReadRequest = ListRequest | MetricsRequest | QueueRequest | StreamRequest;

/** What of the session decides a request. */
export interface RequestContext {
  /** The tenant the connection names. */
  readonly tenant?: string;
  /** Whether the key is an admin key. */
  readonly admin: boolean;
  /** Epoch milliseconds, for a range that ends now. */
  readonly now: number;
}

const PAGE = ["search", "limit", "offset"] as const;
const RANGE = ["from", "to", "aggregation"] as const;
const WINDOW = ["seconds", "limit"] as const;

/** Every read, and the members it takes. */
const MEMBERS = {
  tenants: PAGE,
  applications: ["tenant", ...PAGE],
  gateways: ["tenant", ...PAGE],
  deviceProfiles: ["tenant", "shared", ...PAGE],
  devices: ["application", ...PAGE],
  multicastGroups: ["application", ...PAGE],
  deviceMetrics: ["device", ...RANGE],
  linkMetrics: ["device", ...RANGE],
  gatewayMetrics: ["gateway", ...RANGE],
  queue: ["device"],
  deviceEvents: ["device", ...WINDOW],
  deviceFrames: ["device", ...WINDOW],
  gatewayFrames: ["gateway", ...WINDOW],
} as const satisfies Readonly<Record<ReadRequest["read"], readonly string[]>>;

const LIST_ROWS = { default: 100, most: 1_000 };
/** The API's offset is an unsigned 32-bit number, which a larger one would wrap around. */
const OFFSET_MOST = 0xffff_ffff;
const WINDOW_SECONDS = { default: 3, most: 30 };
const WINDOW_ENTRIES = { default: 50, most: 500 };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const monthsBefore = (time: number, months: number) => {
  const date = new Date(time);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.getTime();
};

/** The range a metrics read covers by default, and the longest it takes: what ChirpStack keeps. */
const RANGES: Readonly<
  Record<Aggregation, { readonly usual: (to: number) => number; readonly first: (to: number) => number; kept: string }>
> = {
  HOUR: { usual: (to) => to - DAY_MS, first: (to) => to - 48 * HOUR_MS, kept: "48 hours" },
  DAY: { usual: (to) => to - 31 * DAY_MS, first: (to) => to - 62 * DAY_MS, kept: "62 days" },
  MONTH: { usual: (to) => monthsBefore(to, 12), first: (to) => monthsBefore(to, 24), kept: "24 months" },
};

const INSTANT = /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d(:\d\d(\.\d{1,9})?)?(Z|[+-]\d\d:\d\d)$/;

function refuse(message: string): never {
  throw new ChirpstackFailure("refused-before-send", `${message} Nothing was sent.`);
}

const listed = (names: readonly string[]) =>
  names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Epoch milliseconds of an ISO instant that names a day of the calendar and its zone. */
function instantOf(value: unknown): number | undefined {
  const match = typeof value === "string" ? INSTANT.exec(value) : null;
  if (match === null) return undefined;
  const [text, year, month, day] = match;
  // A day past the end of its month parses to the next month in one runtime and to nothing in another.
  if (new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDate() !== Number(day)) return undefined;
  const time = Date.parse(text);
  return Number.isNaN(time) ? undefined : time;
}

function objectOf(text: string): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    refuse(
      `A read is one JSON object such as {"read": "devices", "application": "<id>"}. The reads are ${listed(Object.keys(MEMBERS))}.`,
    );
  return value as Readonly<Record<string, unknown>>;
}

/** The members of one read, each read once in its own form. */
function membersOf(read: string, members: Readonly<Record<string, unknown>>) {
  const has = (name: string) => Object.hasOwn(members, name);
  const identifier = (name: string, form: (value: unknown) => string | undefined, words: string) => {
    if (!has(name)) return undefined;
    return form(members[name]) ?? refuse(`"${name}" must be ${words}.`);
  };
  const required = (name: string, article: string, form: typeof readEui, words: string) =>
    identifier(name, form, words) ?? refuse(`"${read}" needs ${article} ${name}: ${words}.`);
  const uuid = "its id, a UUID, as the tree and the lists show it";
  const eui = "its EUI-64, 16 hexadecimal digits";
  return {
    has,
    whole(name: string, least: number, most: number, usual: number): number {
      if (!has(name)) return usual;
      const value = members[name];
      if (typeof value === "number" && Number.isInteger(value) && value >= least && value <= most) return value;
      return refuse(`"${name}" must be a whole number from ${least} to ${most}.`);
    },
    text(name: string): string | undefined {
      const value = members[name];
      return !has(name) || typeof value === "string" ? (value as string) : refuse(`"${name}" must be text.`);
    },
    flag(name: string): boolean | undefined {
      const value = members[name];
      return !has(name) || typeof value === "boolean" ? (value as boolean) : refuse(`"${name}" must be true or false.`);
    },
    instant(name: string, usual: number): number {
      if (!has(name)) return usual;
      return (
        instantOf(members[name]) ?? refuse(`"${name}" must be a time with its zone, such as 2026-12-28T00:00:00Z.`)
      );
    },
    tenant: () => identifier("tenant", readUuid, uuid),
    application: () => required("application", "an", readUuid, uuid),
    device: () => required("device", "a", readEui, eui),
    gateway: () => required("gateway", "a", readEui, eui),
    aggregation(): Aggregation {
      const value = has("aggregation") ? members.aggregation : "HOUR";
      if (typeof value === "string" && Object.hasOwn(RANGES, value)) return value as Aggregation;
      return refuse('"aggregation" must be HOUR, DAY or MONTH.');
    },
  };
}

type Members = ReturnType<typeof membersOf>;

function tenantFor(read: ListName, members: Members, context: RequestContext): string {
  const tenant = members.tenant() ?? context.tenant;
  if (tenant === undefined)
    return refuse(`"${read}" needs a tenant: name one in the request, or set Tenant ID in the connection.`);
  if (context.tenant !== undefined && tenant !== context.tenant)
    return refuse(`The request names another tenant than the connection's Tenant ID.`);
  return tenant;
}

function listRequest(read: ListName, members: Members, context: RequestContext): ListRequest {
  if (read === "tenants" && !context.admin)
    refuse("Only an admin key lists tenants, and this connection's key reaches one tenant.");
  const search = members.text("search");
  const shared = members.flag("shared");
  return {
    read,
    ...(read === "tenants"
      ? {}
      : read === "devices" || read === "multicastGroups"
        ? { application: members.application() }
        : { tenant: tenantFor(read, members, context) }),
    ...(search === undefined ? {} : { search }),
    ...(shared === undefined ? {} : { shared }),
    limit: members.whole("limit", 1, LIST_ROWS.most, LIST_ROWS.default),
    offset: members.whole("offset", 0, OFFSET_MOST, 0),
  };
}

function metricsRequest(read: MetricsName, id: string, members: Members, now: number): MetricsRequest {
  const aggregation = members.aggregation();
  const { usual, first, kept } = RANGES[aggregation];
  const to = members.instant("to", now);
  const from = members.instant("from", usual(to));
  if (from >= to) refuse('"from" must be before "to".');
  if (from < first(to)) refuse(`ChirpStack keeps ${kept} of ${aggregation} metrics: ask for no longer a range.`);
  return { read, id, from, to, aggregation };
}

/** @throws {ChirpstackFailure} Of kind `refused-before-send`, for a text that is no read of the table. */
export function readRequest(text: string, context: RequestContext): ReadRequest {
  const request = objectOf(text);
  const { read, ...rest } = request;
  if (typeof read !== "string" || !Object.hasOwn(MEMBERS, read))
    return refuse(`"read" must name one of the reads: ${listed(Object.keys(MEMBERS))}.`);
  const name = read as ReadRequest["read"];
  const taken: readonly string[] = MEMBERS[name];
  const unknown = Object.keys(rest).find((member) => !taken.includes(member));
  if (unknown !== undefined) refuse(`"${name}" takes no "${unknown}". It takes ${listed(taken)}.`);
  const members = membersOf(name, rest);
  switch (name) {
    case "deviceMetrics":
    case "linkMetrics":
      return metricsRequest(name, members.device(), members, context.now);
    case "gatewayMetrics":
      return metricsRequest(name, members.gateway(), members, context.now);
    case "queue":
      return { read: name, id: members.device() };
    case "deviceEvents":
    case "deviceFrames":
    case "gatewayFrames":
      return {
        read: name,
        id: name === "gatewayFrames" ? members.gateway() : members.device(),
        seconds: members.whole("seconds", 1, WINDOW_SECONDS.most, WINDOW_SECONDS.default),
        limit: members.whole("limit", 1, WINDOW_ENTRIES.most, WINDOW_ENTRIES.default),
      };
    default:
      return listRequest(name, members, context);
  }
}
