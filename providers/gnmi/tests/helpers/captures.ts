/**
 * Captured answers of real targets, as tests/live/gnmi-capture.ts wrote them, and a target of this process that
 * replays one: each request is answered with what the real target answered to the same request, and a request nobody
 * captured fails its call by name.
 *
 * A message is kept as the loader decodes it. JSON has no bytes, so a JSON value is kept as its text and any other
 * bytes as base64; members that are null or an empty list say nothing on the wire and are left out.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type FakeTarget, type Received, startTarget, Status } from "./fake-target";

export const CAPTURED_TARGETS = ["sysrepo-gnmi", "lemming", "gnxi"] as const;
export type CapturedTarget = (typeof CAPTURED_TARGETS)[number];

export interface Exchange {
  readonly call: Received["call"];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly request: object;
  readonly messages: readonly object[];
  /** How the call ended when it did not end well. */
  readonly status?: { readonly code: number; readonly details: string };
}

export interface Capture {
  readonly provenance: Readonly<Record<string, string>>;
  readonly exchanges: readonly Exchange[];
}

const TEXT = new Set(["json_val", "json_ietf_val"]);
const BYTES = new Set(["bytes_val", "proto_bytes", "value"]);

/** A decoded message as JSON keeps it. */
export function toStored(value: unknown, member = ""): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value).toString(TEXT.has(member) ? "utf8" : "base64");
  if (Array.isArray(value)) return value.map((item) => toStored(item));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null && !(Array.isArray(item) && item.length === 0))
      .map(([name, item]) => [name, toStored(item, name)]),
  );
}

function fromStored(value: unknown, member = "", inPath = false): unknown {
  if (typeof value === "string" && !inPath) {
    if (TEXT.has(member)) return Buffer.from(value, "utf8");
    if (BYTES.has(member)) return Buffer.from(value, "base64");
  }
  if (Array.isArray(value)) return value.map((item) => fromStored(item, "", inPath));
  if (value === null || typeof value !== "object") return value;
  // A list key may be named like a member that holds bytes.
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, fromStored(item, name, name === "key")]),
  );
}

export function readCapture(target: CapturedTarget): Capture {
  const file = join(import.meta.dir, "..", "fixtures", target, "capture.json");
  return JSON.parse(readFileSync(file, "utf8")) as Capture;
}

/** Starts a target that answers as `target` did. */
export function replay(target: CapturedTarget): Promise<FakeTarget> {
  const { exchanges } = readCapture(target);
  const captured = ({ call, metadata, request }: Received): Exchange | Status => {
    const stored = toStored(request);
    return (
      exchanges.find(
        (one) =>
          one.call === call && isDeepStrictEqual(one.metadata, metadata) && isDeepStrictEqual(one.request, stored),
      ) ?? new Status(13, `no captured answer for ${call} ${JSON.stringify(stored)}`)
    );
  };
  const unary = <T>(received: Received, read: (message: object) => T): T | Status => {
    const one = captured(received);
    if (one instanceof Status) return one;
    if (one.status !== undefined) return new Status(one.status.code, one.status.details);
    return read(fromStored(one.messages[0]) as object);
  };
  return startTarget({
    capabilities: (received) => unary(received, (message) => message),
    get: (received) => unary(received, (message) => (message as { notification?: [] }).notification ?? []),
    once: (received) => {
      const one = captured(received);
      if (one instanceof Status) return [one];
      const end = one.status === undefined ? [] : [new Status(one.status.code, one.status.details)];
      return [...(one.messages.map((message) => fromStored(message)) as []), ...end];
    },
  });
}
