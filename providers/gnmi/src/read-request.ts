/**
 * The editor's read request: one JSON object that names a Get or a Subscribe ONCE.
 *
 *   { "get": "/interfaces/interface[name=Ethernet1/0]", "depth": 2 }
 *   { "once": "/interfaces/interface[name=*]/state/counters", "origin": "openconfig" }
 *
 * Every rule it breaks is refused before anything is sent, with the rule's code and a sentence that says what to
 * write. What the package will never do, a write or a lasting subscription, has rules of its own, so a user who asks
 * for one learns that and not that a field is unknown.
 */
import { repeatsAKey } from "@libredb/provider-sdk/values";
import { DEFAULT_ROWS, MAX_JSON_DEPTH, MAX_REQUEST_CHARACTERS, MAX_REQUEST_PATHS, MAX_ROWS } from "./constants";
import { RequestRefusal } from "./errors";
import type { GetType } from "./grpc-client";
import { parseRequestPath, type Path, visible } from "./paths";
import { isWithheldName } from "./withheld";

export interface ReadRequest {
  readonly way: "get" | "once";
  readonly paths: readonly Path[];
  readonly type: GetType;
  readonly depth?: number;
  /** Absent where the request leaves the connection's own Path origin in place. */
  readonly origin?: string;
  readonly limit: number;
}

const FORM = 'Write one JSON object, such as { "get": "/interfaces" } or { "once": "/system/state" }.';
const TYPES: readonly GetType[] = ["ALL", "CONFIG", "STATE", "OPERATIONAL"];
const FIELDS: ReadonlySet<string> = new Set(["get", "once", "type", "depth", "origin", "limit"]);
const WRITES: ReadonlySet<string> = new Set(["set", "update", "replace", "delete", "union_replace"]);
const MODES: ReadonlySet<string> = new Set(["stream", "poll", "mode", "subscribe"]);

const ORIGIN = /^[A-Za-z0-9._-]{0,64}$/;
/** An origin whose values are command-line text: `cli`, `openconfig-cli`, `vendor_cli`. */
const CLI_ORIGIN = /(?:^|[._-])cli(?:$|[._-])/i;

/** The rule `origin` breaks and why, or undefined; the empty text names no origin and is taken. */
export function originProblem(origin: string): readonly ["bad-origin" | "cli-origin", string] | undefined {
  if (!ORIGIN.test(origin)) {
    return ["bad-origin", "a path origin holds at most 64 letters, digits, dots, hyphens and underscores"];
  }
  return CLI_ORIGIN.test(origin)
    ? ["cli-origin", "a cli origin asks the device for command-line text, which this provider does not read"]
    : undefined;
}

function refuse(rule: string, sentence: string): RequestRefusal {
  return new RequestRefusal(rule, `${sentence} Nothing was sent.`);
}

function bodyOf(statement: string): Record<string, unknown> {
  if (statement.length > MAX_REQUEST_CHARACTERS) {
    throw refuse("too-large", `The request is longer than ${MAX_REQUEST_CHARACTERS} characters.`);
  }
  let body: unknown;
  try {
    body = JSON.parse(statement);
  } catch {
    throw refuse("not-json", `The request is not JSON. ${FORM}`);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw refuse("not-an-object", `The request is JSON but not an object. ${FORM}`);
  }
  if (repeatsAKey(statement)) throw refuse("repeated-key", "The request writes one field twice.");
  return body as Record<string, unknown>;
}

function checkFields(names: readonly string[]): void {
  for (const name of names) {
    if (WRITES.has(name)) {
      throw refuse("set-refused", "This provider only reads: it has no Set call, so it cannot change a device.");
    }
    if (MODES.has(name)) {
      throw refuse(
        "mode-refused",
        'This provider answers one request with one answer and keeps no subscription open. Use "once" to read the values as they are now.',
      );
    }
    if (!FIELDS.has(name)) {
      throw refuse(
        "unknown-field",
        `The request has a field this provider does not know: ${visible(name).slice(0, 64)}. ${FORM}`,
      );
    }
  }
}

function pathsOf(value: unknown, way: string): Path[] {
  const texts: unknown[] = Array.isArray(value) ? value : [value];
  if (texts.length === 0 || texts.length > MAX_REQUEST_PATHS || !texts.every((text) => typeof text === "string")) {
    throw refuse("bad-path", `"${way}" takes one path or a list of 1 to ${MAX_REQUEST_PATHS} paths, each a text.`);
  }
  return (texts as string[]).map((text) => {
    const path = parseRequestPath(text);
    if (path.every(({ name }) => name === "*")) {
      throw refuse(
        "root-refused",
        "A path that names no node, / or /*, would read the whole device. Name one below it.",
      );
    }
    if (path.some(({ name }) => name === "...")) {
      throw refuse(
        "multi-level-wildcard",
        "The wildcard ... can select the whole device, so it is not sent. Use * for one level.",
      );
    }
    if (path.some(({ name, key }) => isWithheldName(name) || Object.keys(key).some(isWithheldName))) {
      throw refuse(
        "withheld-path",
        "The path names a node that holds key material, such as a password or a private key, and this provider never shows its value.",
      );
    }
    return path;
  });
}

function wholeNumber(value: unknown, most: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= most;
}

export function parseReadRequest(statement: string): ReadRequest {
  const body = bodyOf(statement);
  checkFields(Object.keys(body));
  const hasGet = "get" in body;
  if (hasGet && "once" in body) throw refuse("two-reads", 'The request names both "get" and "once". Keep one of them.');
  if (!hasGet && !("once" in body)) throw refuse("no-read", `The request names nothing to read. ${FORM}`);
  const way = hasGet ? "get" : "once";
  const paths = pathsOf(body[way], way);
  const { type, depth, origin, limit } = body;
  if (type !== undefined && !(hasGet && TYPES.some((known) => known === type))) {
    throw refuse("bad-type", `"type" goes with "get" and is one of ${TYPES.join(", ")}.`);
  }
  if (depth !== undefined && !(hasGet && wholeNumber(depth, MAX_JSON_DEPTH))) {
    throw refuse("bad-depth", `"depth" goes with "get" and is a whole number from 1 to ${MAX_JSON_DEPTH}.`);
  }
  if (origin !== undefined) {
    const problem =
      typeof origin === "string" ? originProblem(origin) : (["bad-origin", "a path origin is a text"] as const);
    if (problem !== undefined) throw refuse(problem[0], `"origin" is refused: ${problem[1]}.`);
  }
  if (limit !== undefined && !wholeNumber(limit, MAX_ROWS)) {
    throw refuse("bad-limit", `"limit" is a whole number of rows from 1 to ${MAX_ROWS}.`);
  }
  return {
    way,
    paths,
    type: (type as GetType | undefined) ?? "ALL",
    ...(depth === undefined ? {} : { depth: depth as number }),
    ...(origin === undefined ? {} : { origin: origin as string }),
    limit: (limit as number | undefined) ?? DEFAULT_ROWS,
  };
}
