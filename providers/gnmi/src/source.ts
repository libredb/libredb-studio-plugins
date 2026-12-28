/** The Source tab: one node's own value as JSON, one level deep for a node that holds others. */
import {
  applySourceBound,
  type CallContext,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  type SourceRequest,
} from "@libredb/provider-sdk/calls";
import { CUTS, MAX_SOURCE_CHARACTERS, MAX_SOURCE_TEXT, READ_MS } from "./constants";
import { RequestRefusal } from "./errors";
import type { GnmiAnswer } from "./grpc-client";
import { byRequestPath, parseKeysPath, type Path, requestPath, samePath, startsWithPath } from "./paths";
import { type GnmiSession, MAY_BE_HIDDEN, readFailure, stepTime, takesOnce } from "./session";
import { jsonText, type JsonValue } from "./values";
import { isWithheldName, withheldWarning } from "./withheld";

const WITHHELD_SOURCE =
  "This node holds key material, such as a password or a private key, by its name, so its value is not read.";

/** The node's value by Get, or every leaf under it where the target does not serve that Get. */
async function read(session: GnmiSession, path: Path, ctx: CallContext): Promise<GnmiAnswer & { way: "get" | "once" }> {
  const time = stepTime(ctx, READ_MS);
  const asked = { paths: [path], origin: session.options.pathOrigin, encoding: session.encoding };
  try {
    if (!session.getMissing) {
      try {
        return { ...(await session.client.get({ ...asked, type: "ALL", depth: 1 }, time)), way: "get" };
      } catch (error) {
        if (!takesOnce(error, session)) throw error;
      }
    }
    return { ...(await session.client.once(asked, time)), way: "once" };
  } catch (error) {
    throw readFailure(error, session, [path], time);
  }
}

/** What the document shows: a value alone, or the leaves of a node that came as several. */
function shownValue(answer: GnmiAnswer & { way: "get" | "once" }, path: Path): JsonValue | undefined {
  // A key value of * is a wildcard to some targets, and their other entries are not this node.
  const own = answer.updates.filter((update) => update.unnamed !== true && startsWithPath(update.path, path));
  const atNode = own.filter((update) => samePath(update.path, path));
  // Some targets answer a Get with the node's leaves, as a Subscribe does.
  const whole = answer.way === "get" && atNode.length > 0;
  const values = (whole ? atNode : own).flatMap(({ path: at, value }) =>
    value?.json === undefined ? [] : [{ path: at, json: value.json }],
  );
  const [first] = values;
  if (first === undefined) return undefined;
  if (values.length === 1 && samePath(first.path, path)) return first.json;
  // Several values at the node itself are the entries of a list without keys.
  if (whole) return values.map(({ json }) => json);
  return byRequestPath(values).map(({ text, item }) => ({ path: text, value: item.json }));
}

interface Truncation {
  readonly limit: number;
  readonly reason: string;
}

/** Which bound cut the answer, or that the target broke it off. */
function truncation(answer: GnmiAnswer): Truncation | undefined {
  if (answer.cut !== undefined) {
    const { limit, text } = CUTS[answer.cut];
    return { limit, reason: `The answer was cut at ${text}.` };
  }
  if (answer.synced) return undefined;
  return { limit: answer.updates.length, reason: "The target ended its answer without saying it was complete." };
}

/** `value` as the document's text, cut at its bound, and what is missing from it for either reason. */
function boundText(value: JsonValue, answer: GnmiAnswer): { readonly text: string; readonly truncated?: Truncation } {
  const { text, truncated: cut } = applySourceBound(jsonText(value, MAX_SOURCE_CHARACTERS), MAX_SOURCE_CHARACTERS);
  const missing = truncation(answer);
  if (cut === undefined) return missing === undefined ? { text } : { text, truncated: missing };
  const reason = `The text was cut at ${MAX_SOURCE_TEXT}.`;
  return {
    text,
    truncated: { limit: cut.limit, reason: missing === undefined ? reason : `${missing.reason} ${reason}` },
  };
}

export async function sourceOf(
  session: GnmiSession,
  request: SourceRequest,
  ctx: CallContext,
): Promise<ObjectSourceDocument> {
  const [key] = request.path;
  if (key === undefined || request.path.length !== 1) {
    throw new RequestRefusal("bad-path", "A node is addressed by one path. Nothing was sent.");
  }
  const path = parseKeysPath(key.endsWith("/") ? key.slice(0, -1) : key);
  const document = (part: ObjectSourcePart): ObjectSourceDocument => ({
    path: [...request.path],
    kind: request.kind,
    parts: [part],
  });
  const named = { id: "value", label: "Value" };
  if (path.some(({ name }) => isWithheldName(name))) {
    return document({ ...named, unavailable: WITHHELD_SOURCE, statement: true });
  }
  const answer = await read(session, path, ctx);
  const value = shownValue(answer, path);
  const withheld = withheldWarning(answer.withheld);
  if (value === undefined) {
    const known = [withheld, truncation(answer)?.reason].filter((reason) => reason !== undefined).join(" ");
    return document({ ...named, unavailable: known === "" ? MAY_BE_HIDDEN : known, statement: true });
  }
  return document({
    ...named,
    label: withheld === undefined ? named.label : `Value (${answer.withheld.values} withheld)`,
    ...boundText(value, answer),
    language: "json",
    form: "complete",
    origin: "rendered",
  });
}
