#!/usr/bin/env node
/**
 * Writes the package's src/proto/descriptor.ts: the part of SurrealDB's protocol the package calls, as the JSON
 * descriptor that `@grpc/proto-loader`'s `fromJSON` reads, so the client loads no `.proto` file at run time.
 *
 * The input is the vendored proto directory beside that file (its README.md records each file's SHA-256). The output
 * holds the two calls of `CALLS` and the messages they reach; every other call of the service is cut here, so no module
 * of the package can encode one. A name of `CALLS` that the protos do not hold fails the run.
 *
 * The output is committed and never edited by hand; the package's tests/unit/descriptor.test.ts regenerates it in
 * memory and fails on any difference.
 *
 * Run from the package's directory: node scripts/generate-surrealdb-descriptor.mjs (the package's `descriptor` script).
 */
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Imported first on purpose: the import below is then the protobufjs copy proto-loader resolves.
import "@grpc/proto-loader";
import protobuf from "protobufjs";

export const SURREALDB_PROTO_DIR = path.resolve(import.meta.dirname, "../src/proto");
export const SURREALDB_DESCRIPTOR_FILE = path.join(SURREALDB_PROTO_DIR, "descriptor.ts");

const SERVICE = "surrealdb.protocol.rpc.v1.SurrealDBService";

/** The calls the descriptor keeps. */
export const CALLS = Object.freeze(["GetCapabilities", "Query"]);

function loadProtos() {
  const root = new protobuf.Root();
  root.resolvePath = (origin, target) => {
    const vendored = path.join(SURREALDB_PROTO_DIR, target);
    // Anything else is a common file protobufjs serves from memory (google/protobuf/*), or missing, which loadSync
    // then refuses with the path it looked for.
    return existsSync(vendored) ? vendored : protobuf.util.path.resolve(origin, target);
  };
  root.loadSync("surrealdb/protocol/rpc/v1/rpc.proto", { keepCase: true });
  root.resolveAll();
  return root;
}

function cut(root) {
  const service = root.lookupService(SERVICE);
  for (const name of CALLS) {
    if (service.methods[name] === undefined) throw new Error(`The vendored protos hold no ${SERVICE}/${name}.`);
  }
  for (const method of service.methodsArray) if (!CALLS.includes(method.name)) service.remove(method);
}

/** Every message and enum the service's calls reach through their fields. */
function reached(root) {
  const seen = new Set();
  const visit = (type) => {
    if (type === null || type === undefined || seen.has(type)) return;
    seen.add(type);
    for (const field of type.fieldsArray ?? []) visit(field.resolvedType);
  };
  for (const method of root.lookupService(SERVICE).methodsArray) {
    visit(method.resolvedRequestType);
    visit(method.resolvedResponseType);
  }
  return seen;
}

/** Removes from `space` what `keep` does not hold, and answers whether anything of it is left. */
function prune(space, keep) {
  for (const child of space.nestedArray) {
    if (child instanceof protobuf.Service) continue;
    const kept = child instanceof protobuf.Namespace && prune(child, keep);
    if (!kept && !keep.has(child)) space.remove(child);
  }
  return space.nestedArray.length > 0;
}

/**
 * What the package sends and reads of the protocol, resolved, with the field names the protos spell.
 * @returns {import("protobufjs").INamespace}
 */
export function loadSurrealdbDescriptor() {
  const root = loadProtos();
  cut(root);
  prune(root, reached(root));
  return root.toJSON({ keepComments: false });
}

/**
 * The committed module's text for `descriptor`. The literal is asserted to `fromJSON`'s parameter type rather than
 * annotated with it, because protobufjs 7.6.6's typings omit fields its own toJSON writes; the descriptor test proves
 * the runtime reading by loading it through `fromJSON`.
 * @param {import("protobufjs").INamespace} descriptor
 * @returns {string}
 */
export function renderSurrealdbDescriptor(descriptor) {
  return `// GENERATED FILE - do not edit. Run: node scripts/generate-surrealdb-descriptor.mjs
//
// Source: surrealdb/surrealdb-protocol's proto files at v0.15.0, vendored in this directory (README.md), cut to the
// calls the package makes by scripts/generate-surrealdb-descriptor.mjs, run from the package's directory.
// tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const SURREALDB_DESCRIPTOR = ${JSON.stringify(descriptor, null, 2)} as Parameters<typeof fromJSON>[0];
`;
}

/** Whether node runs this file as its program; both sides are made real, so a symlinked checkout still writes. */
function isDirectExecution(argv1) {
  return (
    argv1 !== undefined && existsSync(argv1) && realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url))
  );
}

if (isDirectExecution(process.argv[1])) {
  if (process.argv.length > 2) {
    console.error("Usage: node scripts/generate-surrealdb-descriptor.mjs");
    process.exit(2);
  }
  writeFileSync(SURREALDB_DESCRIPTOR_FILE, renderSurrealdbDescriptor(loadSurrealdbDescriptor()));
  console.log("Wrote src/proto/descriptor.ts");
}
