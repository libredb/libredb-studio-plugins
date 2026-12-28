#!/usr/bin/env node
/**
 * Writes the package's src/proto/descriptor.ts: the part of gNMI the package calls, as the JSON descriptor that
 * `@grpc/proto-loader`'s `fromJSON` reads, so the client loads no `.proto` file at run time.
 *
 * The input is the vendored proto directory beside that file (its README.md records each file's SHA-256). The output is
 * smaller than the input on purpose: what the package must never send is cut here, so no module of it can encode it.
 * `LEFT_OUT` names what goes: the Set call, the POLL subscription mode with its message, and every extension but
 * Depth. STREAM stays, because it is the enum's zero: an unset mode means it on the wire whether it is named or not.
 * A message or enum the three remaining calls no longer reach is dropped after it. A name listed there that the protos
 * do not hold fails the run, so an upgrade cannot bring one back under another name unseen.
 *
 * The output is committed and never edited by hand; the package's tests/unit/descriptor.test.ts regenerates it in
 * memory and fails on any difference.
 *
 * Run from the package's directory: node scripts/generate-gnmi-descriptor.mjs (the package's `descriptor` script).
 */
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Imported first on purpose: loading proto-loader registers google/protobuf/descriptor.proto, which gnmi.proto imports
// and protobufjs does not bundle, as a common file of the protobufjs copy proto-loader resolves. The package's exact
// protobufjs pin keeps the import below that same copy.
import "@grpc/proto-loader";
import protobuf from "protobufjs";

export const GNMI_PROTO_DIR = path.resolve(import.meta.dirname, "../src/proto");
export const GNMI_DESCRIPTOR_FILE = path.join(GNMI_PROTO_DIR, "descriptor.ts");

/** How gnmi.proto names the extension file, by its repository's import path. */
const UPSTREAM_PREFIX = "github.com/openconfig/gnmi/proto/";

const SERVICE = "gnmi.gNMI";

/** What the descriptor leaves out, by its full name: methods, fields and enum values. */
export const LEFT_OUT = Object.freeze({
  methods: ["Set"],
  fields: [
    ["gnmi.SubscribeRequest", "poll"],
    ["gnmi_ext.Extension", "registered_ext"],
    ["gnmi_ext.Extension", "master_arbitration"],
    ["gnmi_ext.Extension", "history"],
    ["gnmi_ext.Extension", "commit"],
    ["gnmi_ext.Extension", "config_subscription"],
  ],
  values: [["gnmi.SubscriptionList.Mode", "POLL"]],
});

/** What stays of the two: anything beside it is a change of the protos to review. */
const KEPT = [
  ["gnmi_ext.Extension", ["depth"]],
  ["gnmi.SubscriptionList.Mode", ["STREAM", "ONCE"]],
];

function loadProtos() {
  const root = new protobuf.Root();
  root.resolvePath = (origin, target) => {
    const name = target.startsWith(UPSTREAM_PREFIX) ? target.slice(UPSTREAM_PREFIX.length) : target;
    const vendored = path.join(GNMI_PROTO_DIR, name);
    // Anything else is a common file protobufjs serves from memory (google/protobuf/*), or missing, which loadSync
    // then refuses with the path it looked for.
    return existsSync(vendored) ? vendored : protobuf.util.path.resolve(origin, target);
  };
  root.loadSync("gnmi/gnmi.proto", { keepCase: true });
  root.resolveAll();
  return root;
}

function required(value, name) {
  if (value === undefined || value === null) {
    throw new Error(`The vendored protos hold no ${name}: review LEFT_OUT in scripts/generate-gnmi-descriptor.mjs.`);
  }
  return value;
}

function cut(root) {
  const service = root.lookupService(SERVICE);
  for (const name of LEFT_OUT.methods) service.remove(required(service.methods[name], `${SERVICE}.${name}`));
  for (const [type, name] of LEFT_OUT.fields) {
    const owner = root.lookupType(type);
    owner.remove(required(owner.fields[name], `${type}.${name}`));
    for (const oneof of owner.oneofsArray) oneof.oneof = oneof.oneof.filter((member) => member !== name);
  }
  for (const [type, name] of LEFT_OUT.values) {
    const owner = root.lookupEnum(type);
    required(owner.values[name], `${type}.${name}`);
    owner.remove(name);
  }
  for (const [name, kept] of KEPT) {
    const owner = root.lookupTypeOrEnum(name);
    const found = Object.keys(owner.fields ?? owner.values);
    if (found.join() !== kept.join()) {
      throw new Error(`${name} holds ${found.join(", ")}, where the package keeps ${kept.join(", ")} alone.`);
    }
  }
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
 * What the package sends and reads of gnmi.proto and gnmi_ext.proto, resolved, with the field names they spell.
 * @returns {import("protobufjs").INamespace}
 */
export function loadGnmiDescriptor() {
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
export function renderGnmiDescriptor(descriptor) {
  return `// GENERATED FILE - do not edit. Run: node scripts/generate-gnmi-descriptor.mjs
//
// Source: openconfig/gnmi's gnmi.proto and gnmi_ext.proto at v0.14.1, vendored in this directory (README.md), cut to
// the calls the package makes by scripts/generate-gnmi-descriptor.mjs, run from the package's directory.
// tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const GNMI_DESCRIPTOR = ${JSON.stringify(descriptor, null, 2)} as Parameters<typeof fromJSON>[0];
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
    console.error("Usage: node scripts/generate-gnmi-descriptor.mjs");
    process.exit(2);
  }
  writeFileSync(GNMI_DESCRIPTOR_FILE, renderGnmiDescriptor(loadGnmiDescriptor()));
  console.log("Wrote src/proto/descriptor.ts");
}
