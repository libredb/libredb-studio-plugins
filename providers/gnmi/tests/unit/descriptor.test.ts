/**
 * The generated descriptor is what the generator makes of the vendored protos, and what it leaves out cannot be
 * encoded: no Set, no POLL, no extension but Depth.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fromJSON } from "@grpc/proto-loader";
import {
  GNMI_DESCRIPTOR_FILE,
  GNMI_PROTO_DIR,
  LEFT_OUT,
  loadGnmiDescriptor,
  renderGnmiDescriptor,
} from "../../scripts/generate-gnmi-descriptor.mjs";
import { GNMI_DESCRIPTOR } from "../../src/proto/descriptor";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const GENERATOR = path.join(PACKAGE, "scripts", "generate-gnmi-descriptor.mjs");

interface Method {
  readonly requestSerialize: (request: object) => Buffer;
}

const loaded = fromJSON(GNMI_DESCRIPTOR, { keepCase: true, enums: String, longs: String, oneofs: true });
const service = loaded["gnmi.gNMI"] as unknown as Readonly<Record<string, Method>>;

describe("the generated descriptor", () => {
  test("the committed file is byte for byte a fresh generation", () => {
    expect(readFileSync(GNMI_DESCRIPTOR_FILE, "utf8")).toBe(renderGnmiDescriptor(loadGnmiDescriptor()));
  });

  test("a node process that loads nothing but the generator makes the same bytes", () => {
    // This file imports proto-loader itself, so only another process shows that the generator needs no help.
    const program =
      `import { loadGnmiDescriptor, renderGnmiDescriptor } from ${JSON.stringify(pathToFileURL(GENERATOR).href)};` +
      "process.stdout.write(renderGnmiDescriptor(loadGnmiDescriptor()));";
    const child = Bun.spawnSync(["node", "--input-type=module", "-e", program], { cwd: PACKAGE });
    expect(child.stderr.toString()).toBe("");
    expect(child.stdout.toString()).toBe(readFileSync(GNMI_DESCRIPTOR_FILE, "utf8"));
  });

  test("an argument is refused with the usage", () => {
    const child = Bun.spawnSync(["node", GENERATOR, "--check"], { cwd: PACKAGE, stderr: "pipe" });
    expect(child.exitCode).toBe(2);
    expect(child.stderr.toString()).toContain("Usage: node scripts/generate-gnmi-descriptor.mjs");
  });
});

describe("what the descriptor cannot say", () => {
  test("the service has three calls and no message of a Set", () => {
    expect(Object.keys(service)).toEqual(["Capabilities", "Get", "Subscribe"]);
    const text = JSON.stringify(GNMI_DESCRIPTOR);
    for (const name of ["SetRequest", "SetResponse", "UpdateResult", "union_replace", "Poll", "MasterArbitration"]) {
      expect(text).not.toContain(name);
    }
  });

  test("a ONCE subscription is encoded as ONCE, and POLL cannot be", () => {
    const subscribe = service["Subscribe"] as Method;
    // Field 1 of the request is the subscription list, whose field 5 is the mode: ONCE is 1, POLL would be 2.
    expect([...subscribe.requestSerialize({ subscribe: { mode: "ONCE" } })]).toEqual([0x0a, 2, 0x28, 1]);
    expect([...subscribe.requestSerialize({ subscribe: { mode: "POLL" } })]).toEqual([0x0a, 0]);
  });

  test("each name the generator leaves out is one the vendored protos hold", () => {
    const protos = ["gnmi/gnmi.proto", "gnmi_ext/gnmi_ext.proto"]
      .map((file) => readFileSync(path.join(GNMI_PROTO_DIR, file), "utf8"))
      .join("\n");
    for (const name of [
      ...LEFT_OUT.methods,
      ...[...LEFT_OUT.fields, ...LEFT_OUT.values].map(([, member]) => member as string),
    ]) {
      expect(protos).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });
});

describe("the vendored files", () => {
  const readme = readFileSync(path.join(GNMI_PROTO_DIR, "README.md"), "utf8");
  const recorded = new Map(
    [...readme.matchAll(/^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|$/gm)].map((row) => [row[1], row[2]]),
  );

  test("are the ones the README lists, each with the digest it records", () => {
    const held = readdirSync(GNMI_PROTO_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(GNMI_PROTO_DIR, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .filter((file) => file !== "README.md" && file !== "descriptor.ts");
    expect(held.sort()).toEqual(([...recorded.keys()] as string[]).sort());
    for (const file of held) {
      const digest = createHash("sha256")
        .update(readFileSync(path.join(GNMI_PROTO_DIR, file)))
        .digest("hex");
      expect({ file, digest }).toEqual({ file, digest: recorded.get(file) as string });
    }
  });
});
