/**
 * The committed descriptor is exactly what the generator makes of the vendored ChirpStack v4.20.2 protos, and it holds
 * the package's read methods and nothing else: no write, no call that answers a key, and no field that carries one.
 *
 * `src/proto/descriptor.ts` is what the gRPC client builds its only stub from, so a method that is not in it cannot be
 * called whatever a credential allows. This file regenerates it in memory and compares the bytes, reads the methods and
 * fields it holds, and holds every vendored file to the digest `src/proto/README.md` records.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fromJSON } from "@grpc/proto-loader";
import {
  CHIRPSTACK_DESCRIPTOR_FILE,
  CHIRPSTACK_PROTO_DIR,
  descriptorOutputFile,
  loadChirpstackDescriptor,
  renderChirpstackDescriptor,
} from "../../scripts/generate-chirpstack-descriptor.mjs";
import { CHIRPSTACK_DESCRIPTOR } from "../../src/proto/descriptor";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const GENERATOR = path.join(PACKAGE, "scripts", "generate-chirpstack-descriptor.mjs");

/** Written out here, apart from the package's own table, so a method added there fails until it is added here too. */
const READ_METHODS = [
  "api.ApplicationService/List",
  "api.DeviceProfileService/Get",
  "api.DeviceProfileService/List",
  "api.DeviceService/Get",
  "api.DeviceService/GetLinkMetrics",
  "api.DeviceService/GetMetrics",
  "api.DeviceService/GetQueue",
  "api.DeviceService/List",
  "api.GatewayService/Get",
  "api.GatewayService/GetMetrics",
  "api.GatewayService/List",
  "api.InternalService/GetDevicesSummary",
  "api.InternalService/GetGatewaysSummary",
  "api.InternalService/StreamDeviceEvents",
  "api.InternalService/StreamDeviceFrames",
  "api.InternalService/StreamGatewayFrames",
  "api.MulticastGroupService/List",
  "api.TenantService/Get",
  "api.TenantService/List",
];

const VENDORED = [
  "LICENSE",
  "api/application.proto",
  "api/device.proto",
  "api/device_profile.proto",
  "api/gateway.proto",
  "api/internal.proto",
  "api/multicast_group.proto",
  "api/tenant.proto",
  "api/user.proto",
  "common/common.proto",
  "google/LICENSE",
  "google/api/annotations.proto",
  "google/api/http.proto",
];

/** Every member name of every message the descriptor holds, with the message that holds it. */
function fieldNames(node: unknown, at: string): string[] {
  const { fields, nested } = node as { fields?: object; nested?: object };
  return [
    ...Object.keys(fields ?? {}).map((name) => `${at}.${name}`),
    ...Object.entries(nested ?? {}).flatMap(([name, child]) => fieldNames(child, `${at}.${name}`)),
  ];
}

describe("the generated descriptor", () => {
  test("is byte for byte what the generator makes of the vendored protos", () => {
    const generated = renderChirpstackDescriptor(loadChirpstackDescriptor());
    expect(readFileSync(CHIRPSTACK_DESCRIPTOR_FILE, "utf8") === generated).toBe(true);
    expect(JSON.stringify(CHIRPSTACK_DESCRIPTOR)).toBe(JSON.stringify(loadChirpstackDescriptor()));
  });

  test("holds the read methods and no other", () => {
    const definition = fromJSON(CHIRPSTACK_DESCRIPTOR, { keepCase: true });
    const methods = Object.entries(definition).flatMap(([service, value]) =>
      "format" in value ? [] : Object.keys(value).map((method) => `${service}/${method}`),
    );
    expect(methods.sort()).toEqual(READ_METHODS);
  });

  test("holds no field that carries a key, a password or a token", () => {
    const names = Object.entries((CHIRPSTACK_DESCRIPTOR as { nested: object }).nested).flatMap(([name, node]) =>
      fieldNames(node, name),
    );
    expect(names.length).toBeGreaterThan(100);
    expect(names.filter((name) => /key|password|secret|token|headers|psk|certificate/i.test(name))).toEqual([]);
  });

  test("carries no comment and no HTTP route of the protos", () => {
    const text = JSON.stringify(CHIRPSTACK_DESCRIPTOR);
    expect(text).not.toContain('"comment"');
    expect(text).not.toContain("google.api.http");
  });
});

describe("the generator's command", () => {
  test("writes the committed bytes to the file --out names, in a node process of its own", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "chirpstack-descriptor-"));
    try {
      const out = path.join(directory, "descriptor.ts");
      const child = Bun.spawnSync(["node", GENERATOR, "--out", out], { cwd: PACKAGE, stdout: "pipe", stderr: "pipe" });
      expect({ code: child.exitCode, stderr: child.stderr.toString() }).toEqual({ code: 0, stderr: "" });
      expect(readFileSync(out).equals(readFileSync(CHIRPSTACK_DESCRIPTOR_FILE))).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("takes no argument or --out with a file, and refuses anything else", () => {
    expect(descriptorOutputFile([])).toBe(CHIRPSTACK_DESCRIPTOR_FILE);
    expect(descriptorOutputFile(["--out", "a.ts"])).toBe(path.resolve("a.ts"));
    for (const args of [["--out"], ["--out", ""], ["--out", "-x"], ["a.ts"], ["--out", "a.ts", "b.ts"]])
      expect(descriptorOutputFile(args)).toBeUndefined();
    const child = Bun.spawnSync(["node", GENERATOR, "--out"], { cwd: PACKAGE, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(2);
    expect(child.stderr.toString()).toBe("Usage: node scripts/generate-chirpstack-descriptor.mjs [--out <file>]\n");
  });
});

describe("the vendored protos", () => {
  test("are the files the README lists, each with the digest it records", () => {
    const readme = readFileSync(path.join(CHIRPSTACK_PROTO_DIR, "README.md"), "utf8");
    const recorded = [...readme.matchAll(/^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|$/gm)].map(
      ([, file, sha256]) => ({ file, sha256 }),
    );
    const actual = VENDORED.map((file) => ({
      file,
      sha256: createHash("sha256")
        .update(readFileSync(path.join(CHIRPSTACK_PROTO_DIR, file)))
        .digest("hex"),
    }));
    expect(recorded).toEqual(actual);
    const files = readdirSync(CHIRPSTACK_PROTO_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(CHIRPSTACK_PROTO_DIR, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      );
    expect(files.sort()).toEqual([...VENDORED, "README.md", "descriptor.ts"].sort());
  });
});
