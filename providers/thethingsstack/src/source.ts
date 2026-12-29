/**
 * The source document of a device or a gateway: one part for each server that holds some of it, read together. The
 * registry entry is the object itself, so its failure is the document's; another part that is absent or that the key
 * may not read says so in its place. A last part names what the drop of keys left out. The JSON parts are partial,
 * since keys are neither asked for nor kept.
 */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { AbsentRecordError, ThethingsstackError } from "./errors";
import { collecting, leftOutSentence } from "./left-out";
import type { ServerRecord } from "./paging";
import { readObjectPath } from "./paths";
import type { RouteId } from "./routes";
import { isConnected } from "./rows";
import type { Surface } from "./surface";

interface Heading {
  readonly id: string;
  readonly label: string;
}

const REGISTRY: Heading = { id: "registry", label: "Registry entry" };
const NETWORK: Heading = { id: "network", label: "Network state" };
const FORMATTER: Heading = { id: "formatter", label: "Uplink formatter" };
const CONNECTION: Heading = { id: "connection", label: "Connection" };
const ENDED_CONNECTION: Heading = { ...CONNECTION, label: "Last connection, now ended" };

const LEFT_OUT: Heading = { id: "left-out", label: "Left out" };

const FORMATTER_TYPE = /^FORMATTER_[A-Z_]{1,40}$/;

/** Whether `json`, which has no space between its values, stays within the bound once it is indented by two. */
function indentedFits(json: string): boolean {
  let length = json.length;
  if (length > SOURCE_CHARACTER_LIMIT) return false;
  let depth = 0;
  // A text in quotes, two brackets with nothing between them, or one character that ends or starts a line.
  for (const [each] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|\[\]|\{\}|[[\]{},:]/g)) {
    if (each === "[" || each === "{") depth += 1;
    else if (each === "]" || each === "}") depth -= 1;
    else if (each === ":") length += 1;
    if (each.length === 1 && each !== ":") length += 1 + 2 * depth;
    if (length > SOURCE_CHARACTER_LIMIT) return false;
  }
  return true;
}

function jsonPart(heading: Heading, body: ServerRecord): ObjectSourcePart {
  const json = JSON.stringify(body);
  const { text, truncated } = applySourceBound(
    indentedFits(json) ? JSON.stringify(body, null, 2) : json,
    SOURCE_CHARACTER_LIMIT,
  );
  const part = { ...heading, text, language: "json", form: "partial", origin: "rendered" } as const;
  return truncated === undefined ? part : { ...part, truncated };
}

/** The network state without the uplinks, which are rows of a read of their own. */
function networkPart(body: ServerRecord): ObjectSourcePart {
  const { mac_state: state, ...rest } = body;
  if (typeof state !== "object" || state === null) return jsonPart(NETWORK, body);
  const { recent_uplinks: _uplinks, ...mac } = state as ServerRecord;
  return jsonPart(NETWORK, { ...rest, mac_state: mac });
}

function formatterPart(body: ServerRecord): ObjectSourcePart {
  const { up_formatter: type, up_formatter_parameter: script } = (body.formatters ?? {}) as ServerRecord;
  if (type === "FORMATTER_JAVASCRIPT" && typeof script === "string" && script.trim() !== "") {
    return { ...FORMATTER, text: script, language: "javascript", form: "complete", origin: "stored" };
  }
  const named = typeof type === "string" && FORMATTER_TYPE.test(type) && type !== "FORMATTER_NONE";
  const unavailable = named
    ? `This device's formatter is of type ${type}, which holds no script here.`
    : "This device has no uplink formatter of its own.";
  return { ...FORMATTER, unavailable, statement: true };
}

export async function readSource(surface: Surface, path: readonly string[]): Promise<ObjectSourceDocument> {
  const { kind, ...ids } = readObjectPath(path);
  const { surface: collector, names } = collecting(surface);
  const body = async (route: RouteId) => (await collector.client.read(route, ids, surface.bounds())).body;
  const registry = async (route: RouteId) => jsonPart(REGISTRY, await body(route));
  /** A part beside the registry entry; its absence is a state, and a missing right hides this part alone. */
  const beside = async (heading: Heading, route: RouteId, part: (body: ServerRecord) => ObjectSourcePart) => {
    try {
      return part(await body(route));
    } catch (error) {
      if (error instanceof AbsentRecordError)
        return { ...heading, unavailable: error.message, statement: true as const };
      if (error instanceof ThethingsstackError && error.kind === "permission") {
        return { ...heading, unavailable: error.message };
      }
      throw error;
    }
  };
  const parts =
    kind === "device"
      ? await Promise.all([
          registry("device"),
          beside(NETWORK, "networkDevice", networkPart),
          beside(FORMATTER, "applicationDevice", formatterPart),
        ])
      : await Promise.all([
          registry("gateway"),
          beside(CONNECTION, "gatewayConnection", (answer) =>
            jsonPart(isConnected(answer) ? CONNECTION : ENDED_CONNECTION, answer),
          ),
        ]);
  const leftOut = leftOutSentence(names);
  return {
    path: [...path],
    kind,
    parts: leftOut === undefined ? parts : [...parts, { ...LEFT_OUT, unavailable: leftOut, statement: true }],
  };
}
