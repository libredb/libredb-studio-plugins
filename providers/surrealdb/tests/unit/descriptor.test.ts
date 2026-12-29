/** The generated descriptor is what the generator makes of the vendored protos, and holds the two calls alone. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fromJSON } from "@grpc/proto-loader";
import {
  CALLS,
  loadSurrealdbDescriptor,
  renderSurrealdbDescriptor,
  SURREALDB_DESCRIPTOR_FILE,
  SURREALDB_PROTO_DIR,
} from "../../scripts/generate-surrealdb-descriptor.mjs";
import { SURREALDB_DESCRIPTOR } from "../../src/proto/descriptor";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const GENERATOR = path.join(PACKAGE, "scripts", "generate-surrealdb-descriptor.mjs");

describe("the generated descriptor", () => {
  test("the committed file is byte for byte a fresh generation", () => {
    expect(readFileSync(SURREALDB_DESCRIPTOR_FILE, "utf8")).toBe(renderSurrealdbDescriptor(loadSurrealdbDescriptor()));
  });

  test("a node process that loads nothing but the generator makes the same bytes", () => {
    const program =
      `import { loadSurrealdbDescriptor, renderSurrealdbDescriptor } from ${JSON.stringify(pathToFileURL(GENERATOR).href)};` +
      "process.stdout.write(renderSurrealdbDescriptor(loadSurrealdbDescriptor()));";
    const child = Bun.spawnSync(["node", "--input-type=module", "-e", program], { cwd: PACKAGE });
    expect(child.stderr.toString()).toBe("");
    expect(child.stdout.toString()).toBe(readFileSync(SURREALDB_DESCRIPTOR_FILE, "utf8"));
  });

  test("an argument is refused with the usage", () => {
    const child = Bun.spawnSync(["node", GENERATOR, "--check"], { cwd: PACKAGE, stderr: "pipe" });
    expect(child.exitCode).toBe(2);
    expect(child.stderr.toString()).toContain("Usage: node scripts/generate-surrealdb-descriptor.mjs");
  });

  test("the service has two calls and no message of another", () => {
    const service = fromJSON(SURREALDB_DESCRIPTOR, {})["surrealdb.protocol.rpc.v1.SurrealDBService"];
    expect(Object.keys(service as object)).toEqual([...CALLS]);
    const text = JSON.stringify(SURREALDB_DESCRIPTOR);
    for (const name of [
      "SigninRequest",
      "UseRequest",
      "BeginTransactionRequest",
      "KillRequest",
      "ImportSurqlRequest",
    ]) {
      expect(text).not.toContain(name);
    }
  });
});

describe("the vendored files", () => {
  const readme = readFileSync(path.join(SURREALDB_PROTO_DIR, "README.md"), "utf8");
  const recorded = new Map(
    [...readme.matchAll(/^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|$/gm)].map((row) => [row[1], row[2]]),
  );

  test("are the ones the README lists, each with the digest it records", () => {
    const held = readdirSync(SURREALDB_PROTO_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(SURREALDB_PROTO_DIR, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      )
      .filter((file) => file !== "README.md" && file !== "descriptor.ts");
    expect(held.sort()).toEqual(([...recorded.keys()] as string[]).sort());
    for (const file of held) {
      const digest = createHash("sha256")
        .update(readFileSync(path.join(SURREALDB_PROTO_DIR, file)))
        .digest("hex");
      expect({ file, digest }).toEqual({ file, digest: recorded.get(file) as string });
    }
  });
});
