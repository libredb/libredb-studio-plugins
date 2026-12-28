/** Runs one read request: the calls it makes, its grid, and what a reader must know of the answer. */
import { ChirpstackFailure } from "./errors";
import type { StreamMethod, Timestamp } from "./messages";
import type { Reads } from "./reads";
import type { ListRequest, MetricsRequest, ReadRequest, StreamName, StreamRequest } from "./request";
import { cutCells, type Grid, listGrid, metricsGrid, queueGrid, streamGrid } from "./results";
import { readWindow } from "./window";

const QUEUE_ROWS = 1_000;
/** The most rows of one metrics read; a gateway's eleven datasets by the hour over two days are about 540. */
const METRIC_ROWS = 10_000;
/** What a window leaves of the call's own time, for its last read and the answer. */
const WINDOW_RESERVE_MS = 1_000;

/** What bounds the run, and whether its key is an admin key. */
export interface RunContext {
  readonly admin: boolean;
  readonly deadline: number;
  readonly signal: AbortSignal;
}

export interface ReadAnswer extends Grid {
  readonly warnings: readonly string[];
}

const figure = (count: number) => count.toLocaleString("en-US");
const timestamp = (time: number): Timestamp => ({
  seconds: String(Math.floor(time / 1000)),
  nanos: (time % 1000) * 1_000_000,
});

const LISTS = {
  tenants: ["TenantService.List", () => ({})],
  applications: ["ApplicationService.List", ({ tenant }: ListRequest) => ({ tenant_id: tenant })],
  gateways: ["GatewayService.List", ({ tenant }: ListRequest) => ({ tenant_id: tenant })],
  deviceProfiles: [
    "DeviceProfileService.List",
    ({ tenant, shared }: ListRequest) =>
      shared === true ? { global_only: true } : { tenant_id: tenant, ...(shared === false && { tenant_only: true }) },
  ],
  devices: ["DeviceService.List", ({ application }: ListRequest) => ({ application_id: application })],
  multicastGroups: ["MulticastGroupService.List", ({ application }: ListRequest) => ({ application_id: application })],
} as const;

async function list(reads: Reads, request: ListRequest, admin: boolean): Promise<ReadAnswer> {
  const { read, search = "", limit, offset } = request;
  const [method, scope] = LISTS[read];
  const answer = await reads.call(method, { ...scope(request), search, limit, offset });
  const { total_count: total } = answer;
  const result = answer.result.slice(0, limit);
  const next = offset + result.length;
  const warnings: string[] = [];
  if (answer.result.length > limit)
    warnings.push(
      `ChirpStack sent ${figure(answer.result.length)} rows where ${figure(limit)} were asked for; these are the first ${figure(limit)}.`,
    );
  if (result.length === 0 && total > 0)
    warnings.push(`No rows: "offset" is past the end of the ${figure(total)} there are.`);
  else if (next < total)
    warnings.push(
      `Rows ${figure(offset + 1)} to ${figure(next)} of ${figure(total)}. The next ones start at "offset": ${next}.`,
    );
  else if (total === 0 && admin && read !== "tenants")
    warnings.push("No rows. ChirpStack also answers this for an id that does not exist.");
  return { ...listGrid(read, result), warnings };
}

async function metrics(reads: Reads, request: MetricsRequest): Promise<ReadAnswer> {
  const { read, id, from, to, aggregation } = request;
  const range = { start: timestamp(from), end: timestamp(to), aggregation };
  const warnings = ["ChirpStack answers 0 for an interval with no data, the same as a measured 0."];
  const cut = (measured: Parameters<typeof metricsGrid>[0], states: Parameters<typeof metricsGrid>[1]): ReadAnswer => {
    const { total, ...grid } = metricsGrid(measured, states, METRIC_ROWS);
    if (total > METRIC_ROWS)
      warnings.push(`ChirpStack sent ${figure(total)} metric rows; these are the first ${figure(METRIC_ROWS)}.`);
    return { ...grid, warnings };
  };
  switch (read) {
    case "deviceMetrics": {
      const { metrics: measured, states } = await reads.call("DeviceService.GetMetrics", { dev_eui: id, ...range });
      return cut(measured, states);
    }
    case "linkMetrics":
      return cut(await reads.call("DeviceService.GetLinkMetrics", { dev_eui: id, ...range }), {});
    case "gatewayMetrics":
      warnings.push("Packets per data rate are not a sum of the packets received.");
      return cut(await reads.call("GatewayService.GetMetrics", { gateway_id: id, ...range }), {});
  }
}

async function queue(reads: Reads, id: string): Promise<ReadAnswer> {
  const { result } = await reads.call("DeviceService.GetQueue", { dev_eui: id });
  const warnings =
    result.length > QUEUE_ROWS
      ? [`The queue holds ${figure(result.length)} downlinks; these are the first ${figure(QUEUE_ROWS)}.`]
      : [];
  return { ...queueGrid(result.slice(0, QUEUE_ROWS)), warnings };
}

const STREAMS: Readonly<Record<StreamName, StreamMethod>> = {
  deviceEvents: "InternalService.StreamDeviceEvents",
  deviceFrames: "InternalService.StreamDeviceFrames",
  gatewayFrames: "InternalService.StreamGatewayFrames",
};

async function streamed(reads: Reads, request: StreamRequest, context: RunContext): Promise<ReadAnswer> {
  const { read, id, seconds, limit } = request;
  const started = Date.now();
  const windowMs = Math.min(seconds * 1000, context.deadline - started - WINDOW_RESERVE_MS);
  if (windowMs <= 0)
    throw new ChirpstackFailure("timeout", "The call has too little time left for a window; nothing was sent.");
  const ofGateway = read === "gatewayFrames";
  const { entries, end } = await readWindow(reads, STREAMS[read], ofGateway ? { gateway_id: id } : { dev_eui: id }, {
    windowMs,
    limit,
    signal: context.signal,
  });
  const listened = Math.max(1, Math.round((Date.now() - started) / 1000));
  // A stream of an id that does not exist is silent too, so silence is reported only of one that does.
  if (entries.length === 0) {
    if (ofGateway) await reads.call("GatewayService.Get", { gateway_id: id });
    else await reads.call("DeviceService.Get", { dev_eui: id });
  }
  const { cut, ...grid } = streamGrid(read, entries);
  const warnings = [
    `This is what ChirpStack retained and sent in ${listened} second${listened === 1 ? "" : "s"}, not a history.`,
  ];
  if (end === "limit") warnings.push(`The window ended at its limit of ${limit} entries; "limit" takes up to 500.`);
  if (end === "bytes") warnings.push("The window ended at 8 MiB, the most this connection reads of one stream.");
  if (end === "server") warnings.push("ChirpStack or a proxy in front of it ended the stream before the window did.");
  const unreadable = entries.filter((entry) => entry.unreadable).length;
  if (unreadable > 0)
    warnings.push(
      unreadable === 1
        ? "1 entry had a body that is not JSON; it is shown with an empty body."
        : `${unreadable} entries had a body that is not JSON; they are shown with an empty body.`,
    );
  if (cut > 0) warnings.push(cutCells(cut));
  return { ...grid, warnings };
}

function answerOf(reads: Reads, request: ReadRequest, context: RunContext): Promise<ReadAnswer> {
  switch (request.read) {
    case "queue":
      return queue(reads, request.id);
    case "deviceMetrics":
    case "linkMetrics":
    case "gatewayMetrics":
      return metrics(reads, request);
    case "deviceEvents":
    case "deviceFrames":
    case "gatewayFrames":
      return streamed(reads, request, context);
    default:
      return list(reads, request, context.admin);
  }
}

/** Runs `request`, and names the key fields its answers lost. */
export async function runRead(reads: Reads, request: ReadRequest, context: RunContext): Promise<ReadAnswer> {
  const answer = await answerOf(reads, request, context);
  const leftOut = reads.leftOut();
  return leftOut === undefined ? answer : { ...answer, warnings: [...answer.warnings, leftOut] };
}
