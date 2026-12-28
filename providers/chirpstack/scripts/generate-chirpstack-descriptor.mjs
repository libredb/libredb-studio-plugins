#!/usr/bin/env node
/**
 * Writes the package's src/proto/descriptor.ts: ChirpStack's API at v4.20.2, pruned to the methods of src/methods.ts and
 * the messages they reach, as the JSON descriptor that `@grpc/proto-loader`'s `fromJSON` reads, so the gRPC client loads
 * no `.proto` file at run time and holds no method outside that table.
 *
 * The input is the vendored proto directory beside the descriptor (its README.md records each file's SHA-256). The
 * output is committed and never edited by hand; tests/unit/descriptor.test.ts regenerates it in memory and fails on any
 * difference.
 *
 * Run from the package's directory: node scripts/generate-chirpstack-descriptor.mjs [--out <file>]. With no argument it
 * rewrites the committed module; with --out it writes the same bytes to <file> and leaves the committed module alone.
 */
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Imported first, for its effect: it registers google/protobuf/struct.proto and its other common files with the one
// protobufjs copy, so the vendored files' imports of them resolve from memory.
import "@grpc/proto-loader";
import protobuf from "protobufjs";
import { CHIRPSTACK_READ_METHODS } from "../src/methods.ts";

export const CHIRPSTACK_PROTO_DIR = path.resolve(import.meta.dirname, "../src/proto");
export const CHIRPSTACK_DESCRIPTOR_FILE = path.join(CHIRPSTACK_PROTO_DIR, "descriptor.ts");

/** The files that define the services of the table; they import the rest. */
const SERVICE_FILES = ["tenant", "application", "device_profile", "device", "gateway", "multicast_group", "internal"];

/** Adds a message or an enum and every type its fields reach to `kept`. */
function keepType(type, kept) {
  if (type === null || kept.has(type)) return;
  kept.add(type);
  if (type instanceof protobuf.Type) for (const field of type.fieldsArray) keepType(field.resolvedType, kept);
}

/** Removes from `namespace` every definition that is neither kept nor holds a kept one. */
function prune(namespace, kept) {
  for (const child of [...namespace.nestedArray]) {
    if (child instanceof protobuf.Namespace) prune(child, kept);
    const holdsKept = child instanceof protobuf.Namespace && child.nestedArray.length > 0;
    if (!kept.has(child) && !holdsKept) namespace.remove(child);
  }
}

/**
 * The pruned API, resolved, with the field names the `.proto` files spell.
 * @returns {import("protobufjs").INamespace}
 */
export function loadChirpstackDescriptor() {
  const root = new protobuf.Root();
  root.resolvePath = (origin, target) => {
    const vendored = path.join(CHIRPSTACK_PROTO_DIR, target);
    // Anything else is a common file protobufjs serves from memory (google/protobuf/*), or missing, which loadSync
    // then refuses with the path it looked for.
    return existsSync(vendored) ? vendored : protobuf.util.path.resolve(origin, target);
  };
  root.loadSync(
    SERVICE_FILES.map((file) => `api/${file}.proto`),
    { keepCase: true },
  );
  root.resolveAll();
  const kept = new Set();
  for (const [name, methods] of Object.entries(CHIRPSTACK_READ_METHODS)) {
    const service = root.lookupService(`api.${name}`);
    kept.add(service);
    for (const method of [...service.methodsArray]) if (!methods.includes(method.name)) service.remove(method);
    for (const name of methods) {
      const method = service.methods[name];
      if (method === undefined) throw new Error(`The vendored protos define no method ${service.name}.${name}.`);
      // The options hold only the method's REST route, which names definitions the pruning removes.
      delete method.options;
      delete method.parsedOptions;
      keepType(method.resolvedRequestType, kept);
      keepType(method.resolvedResponseType, kept);
    }
  }
  prune(root, kept);
  return root.toJSON({ keepComments: false });
}

/**
 * The committed module's text for `descriptor`. The literal is asserted to `fromJSON`'s parameter type rather than
 * annotated with it, because protobufjs 7.6.6's typings omit fields its own toJSON writes.
 * @param {import("protobufjs").INamespace} descriptor
 * @returns {string}
 */
export function renderChirpstackDescriptor(descriptor) {
  return `// GENERATED FILE - do not edit. Run: node scripts/generate-chirpstack-descriptor.mjs
//
// Source: ChirpStack's API at v4.20.2, vendored in this directory (README.md), pruned to the methods of src/methods.ts
// and the messages they reach. tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const CHIRPSTACK_DESCRIPTOR = ${JSON.stringify(descriptor, null, 2)} as Parameters<typeof fromJSON>[0];
`;
}

const USAGE = "Usage: node scripts/generate-chirpstack-descriptor.mjs [--out <file>]";

/**
 * The file the command writes: the committed module with no argument, or the file `--out <file>` names; any other
 * argument list answers `undefined`, which the command refuses.
 * @param {readonly string[]} args
 * @returns {string | undefined}
 */
export function descriptorOutputFile(args) {
  if (args.length === 0) return CHIRPSTACK_DESCRIPTOR_FILE;
  const [flag, file] = args;
  if (args.length !== 2 || flag !== "--out" || !file || file.startsWith("-")) return undefined;
  return path.resolve(file);
}

/** Whether node runs this file as its program rather than a module that imports it. */
function isDirectExecution(argv1) {
  return (
    argv1 !== undefined && existsSync(argv1) && realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url))
  );
}

if (isDirectExecution(process.argv[1])) {
  const outputFile = descriptorOutputFile(process.argv.slice(2));
  if (outputFile === undefined) {
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    writeFileSync(outputFile, renderChirpstackDescriptor(loadChirpstackDescriptor()));
    console.log(`Wrote ${path.basename(outputFile)}`);
  }
}
