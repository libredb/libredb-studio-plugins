/**
 * One read request run: the routes it reads, the page cut from them, and what the user is told beside the rows. A list
 * is paged by the server; one record and a device's few uplinks are cut here.
 */
import type { PageBound } from "@libredb/provider-sdk/calls";
import { AbsentRecordError, refusedBeforeSend } from "./errors";
import { collecting, leftOutSentence } from "./left-out";
import { serverList } from "./objects";
import { type ServerRecord, readWindow } from "./paging";
import { type ReadRequest, readRequest } from "./request";
import type { RouteId, RouteIds } from "./routes";
import {
  APPLICATION_COLUMNS,
  type Columns,
  DEVICE_COLUMNS,
  DEVICE_DETAIL_COLUMNS,
  GATEWAY_COLUMNS,
  GATEWAY_DETAIL_COLUMNS,
  toRow,
  UPLINK_COLUMNS,
  uplinksOf,
} from "./rows";
import type { Surface } from "./surface";

/** The most rows one read answers, whatever its page asks for. */
export const UNLIMITED_ROWS = 10_000;

const LIST_CHANGED = "The list changed while it was read, so a row may be missing or shown twice. Read it again.";

const UPLINKS_KEPT =
  "The Network Server keeps the last 20 uplinks of a device. Their payload is encrypted and is not shown.";

export interface ReadAnswer {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly warnings: readonly string[];
  /** Whether the read stopped at `UNLIMITED_ROWS` with rows left. */
  readonly bounded: boolean;
}

interface Window {
  readonly offset: number;
  readonly limit: number;
}

function windowOf(page: PageBound): Window {
  if ("unlimited" in page) return { offset: 0, limit: UNLIMITED_ROWS };
  return { offset: page.offset, limit: Math.min(page.limit, UNLIMITED_ROWS) };
}

/** The rows of records already read whole, cut to the page. */
function held<Source>(
  columns: Columns<Source>,
  sources: readonly Source[],
  { offset, limit }: Window,
  warnings: readonly string[] = [],
): ReadAnswer {
  const rows = sources.slice(offset, offset + limit).map((source) => toRow(columns, source));
  return { columns: Object.keys(columns), rows, warnings, bounded: false };
}

/** A record of a server that may not hold it, undefined where it does not. */
async function optional(surface: Surface, route: RouteId, ids: RouteIds): Promise<ServerRecord | undefined> {
  try {
    return (await surface.client.read(route, ids, surface.bounds())).body;
  } catch (error) {
    if (error instanceof AbsentRecordError) return undefined;
    throw error;
  }
}

const record = async (surface: Surface, route: RouteId, ids: RouteIds) =>
  (await surface.client.read(route, ids, surface.bounds())).body;

type ListRequest = Extract<ReadRequest, { readonly order: string }>;

async function readList(surface: Surface, request: ListRequest, page: PageBound): Promise<ReadAnswer> {
  const { read, order } = request;
  const { entity } = surface.key;
  const window = windowOf(page);
  const columns = { applications: APPLICATION_COLUMNS, devices: DEVICE_COLUMNS, gateways: GATEWAY_COLUMNS }[read];
  // The server answers an application's and a gateway's key an empty list of either kind, so the one entity such a key
  // has is read by its id, and the list it can never fill is refused.
  if (read !== "devices" && (entity.kind === "application" || entity.kind === "gateway")) {
    if (read !== `${entity.kind}s`) {
      const owner = entity.kind === "application" ? "an application" : "a gateway";
      throw refusedBeforeSend(`This is the API key of ${owner}, which lists no ${read}.`);
    }
    return held(columns, [await record(surface, entity.kind, { [entity.kind]: entity.id })], window);
  }
  const list =
    request.read === "devices" ? serverList("devices", order, request.application) : serverList(request.read, order);
  const { records, total, changed } = await readWindow(surface, list, window.offset, window.limit);
  const asked = "unlimited" in page ? Number.POSITIVE_INFINITY : page.limit;
  const more = total === null || total > window.offset + records.length;
  const bounded = records.length === UNLIMITED_ROWS && asked > UNLIMITED_ROWS && more;
  const count = UNLIMITED_ROWS.toLocaleString("en-US");
  const of = total === null ? "" : ` of ${total.toLocaleString("en-US")}`;
  return {
    columns: Object.keys(columns),
    rows: records.map((each) => toRow(columns, each)),
    warnings: [
      ...(bounded ? [`${count}${of} rows are shown, the most one read answers.`] : []),
      ...(changed ? [LIST_CHANGED] : []),
    ],
    bounded,
  };
}

export async function runRead(surface: Surface, text: string, page: PageBound): Promise<ReadAnswer> {
  const request = readRequest(text);
  const { surface: collector, names } = collecting(surface);
  const answer = await read(collector, request, page);
  const leftOut = leftOutSentence(names);
  return leftOut === undefined ? answer : { ...answer, warnings: [...answer.warnings, leftOut] };
}

async function read(surface: Surface, request: ReadRequest, page: PageBound): Promise<ReadAnswer> {
  const window = windowOf(page);
  switch (request.read) {
    case "applications":
    case "devices":
    case "gateways":
      return readList(surface, request, page);
    case "device": {
      const [registry, network, application] = await Promise.all([
        record(surface, "device", request),
        optional(surface, "networkDevice", request),
        optional(surface, "applicationDevice", request),
      ]);
      return held(DEVICE_DETAIL_COLUMNS, [{ registry, network, application }], window);
    }
    case "gateway": {
      const [registry, connection] = await Promise.all([
        record(surface, "gateway", request),
        optional(surface, "gatewayConnection", request),
      ]);
      return held(GATEWAY_DETAIL_COLUMNS, [{ registry, connection }], window);
    }
    case "uplinks": {
      const network = await optional(surface, "networkDevice", request);
      if (network === undefined) {
        return held(UPLINK_COLUMNS, [], window, ["The device is not registered in the Network Server."]);
      }
      return held(UPLINK_COLUMNS, uplinksOf(network), window, [UPLINKS_KEPT]);
    }
  }
}
