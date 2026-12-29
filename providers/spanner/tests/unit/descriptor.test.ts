/**
 * The generated descriptor is what the generator makes of the vendored protos, and what it leaves out cannot be
 * encoded: no mutation, no partition, no transaction begun inside a statement.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fromJSON } from "@grpc/proto-loader";
import {
  CALLS,
  SPANNER_DESCRIPTOR_FILE,
  SPANNER_PROTO_DIR,
  loadSpannerDescriptor,
  renderSpannerDescriptor,
} from "../../scripts/generate-spanner-descriptor.mjs";
import { SPANNER_DESCRIPTOR } from "../../src/proto/descriptor";
import { RPCS } from "../../src/rpc";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const GENERATOR = path.join(PACKAGE, "scripts", "generate-spanner-descriptor.mjs");

interface Method {
  readonly requestSerialize: (request: object) => Buffer;
}

const loaded = fromJSON(SPANNER_DESCRIPTOR, { keepCase: true, enums: String, longs: String, oneofs: true });
const service = loaded["google.spanner.v1.Spanner"] as unknown as Readonly<Record<string, Method>>;

describe("the generated descriptor", () => {
  test("the committed file is byte for byte a fresh generation", () => {
    expect(readFileSync(SPANNER_DESCRIPTOR_FILE, "utf8")).toBe(renderSpannerDescriptor(loadSpannerDescriptor()));
  });

  test("a node process that loads nothing but the generator makes the same bytes", () => {
    // This file imports proto-loader itself, so only another process shows that the generator needs no help.
    const program =
      `import { loadSpannerDescriptor, renderSpannerDescriptor } from ${JSON.stringify(pathToFileURL(GENERATOR).href)};` +
      "process.stdout.write(renderSpannerDescriptor(loadSpannerDescriptor()));";
    const child = Bun.spawnSync(["node", "--input-type=module", "-e", program], { cwd: PACKAGE });
    expect(child.stderr.toString()).toBe("");
    expect(child.stdout.toString()).toBe(readFileSync(SPANNER_DESCRIPTOR_FILE, "utf8"));
  });

  test("an argument is refused with the usage", () => {
    const child = Bun.spawnSync(["node", GENERATOR, "--check"], { cwd: PACKAGE, stderr: "pipe" });
    expect(child.exitCode).toBe(2);
    expect(child.stderr.toString()).toContain("Usage: node scripts/generate-spanner-descriptor.mjs");
  });
});

describe("what the descriptor cannot say", () => {
  const text = JSON.stringify(SPANNER_DESCRIPTOR);

  test("it holds the ten calls of the package and no other", () => {
    const held = Object.entries(loaded)
      .filter(([, each]) => !("format" in each))
      .flatMap(([service, calls]) => Object.keys(calls).map((name) => [service, name]));
    const listed = Object.entries(RPCS).map(([name, { service }]) => [service, name]);
    expect(held.sort()).toEqual(listed.sort());
    expect(Object.values(CALLS).flat().sort()).toEqual(Object.keys(RPCS).sort());
  });

  test("no mutation, no partition, no batch and no message a statement begins a transaction with", () => {
    for (const name of [
      "Mutation",
      "mutations",
      "PartitionQueryRequest",
      "partitioned_dml",
      "partition_token",
      "ExecuteBatchDmlRequest",
      "KeySet",
      "single_use_transaction",
      "begin",
      "multiplexed",
      "query_options",
      "proto_descriptors",
      "directed_read_options",
    ]) {
      expect(text).not.toContain(`"${name}"`);
    }
  });

  test("a commit is encoded as its session and its transaction, whatever it is given", () => {
    const commit = service.Commit as Method;
    const plain = { session: "s", transaction_id: Buffer.from("t") };
    expect([...commit.requestSerialize({ ...plain, mutations: [{ insert: {} }] })]).toEqual([
      ...commit.requestSerialize(plain),
    ]);
  });
});

describe("the vendored files", () => {
  const readme = readFileSync(path.join(SPANNER_PROTO_DIR, "README.md"), "utf8");
  const recorded = new Map(
    [...readme.matchAll(/^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|$/gm)].map((row) => [row[1], row[2]]),
  );

  test("are the ones the README lists, each with the digest it records", () => {
    const held = readdirSync(SPANNER_PROTO_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(SPANNER_PROTO_DIR, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      )
      .filter((file) => file !== "README.md" && file !== "descriptor.ts");
    expect(held.sort()).toEqual(([...recorded.keys()] as string[]).sort());
    for (const file of held) {
      const digest = createHash("sha256")
        .update(readFileSync(path.join(SPANNER_PROTO_DIR, file)))
        .digest("hex");
      expect({ file, digest }).toEqual({ file, digest: recorded.get(file) as string });
    }
  });
});
