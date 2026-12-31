#!/usr/bin/env node
/**
 * Writes the package's src/proto/descriptor.ts: the part of Spanner's API the package calls, as the JSON descriptor
 * that `@grpc/proto-loader`'s `fromJSON` reads, so the client loads no `.proto` file at run time.
 *
 * The input is the vendored proto directory beside that file (its README.md records each file's SHA-256). `CALLS` and
 * `KEPT` are closed lists: a call, a message or a field that is not on them is left out, so no module of the package can
 * encode it. A commit therefore carries no mutations, and a transaction can neither be partitioned nor begun inside a
 * statement. A name on the lists that the protos do not hold fails the run, so an upgrade cannot drop one unseen.
 *
 * The output is committed and never edited by hand; the package's tests/unit/descriptor.test.ts regenerates it in
 * memory and fails on any difference.
 *
 * Run from the package's directory: node scripts/generate-spanner-descriptor.mjs (the package's `descriptor` script).
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Imported first on purpose: loading proto-loader registers google/protobuf/descriptor.proto, which operations.proto
// extends and protobufjs does not bundle, as a common file of the protobufjs copy proto-loader resolves. The package's
// exact protobufjs pin keeps the import below that same copy.
import "@grpc/proto-loader";
import protobuf from "protobufjs";

export const SPANNER_PROTO_DIR = path.resolve(import.meta.dirname, "../src/proto");
export const SPANNER_DESCRIPTOR_FILE = path.join(SPANNER_PROTO_DIR, "descriptor.ts");

/** The vendored files. Each is parsed by itself, so an import of a file that is not vendored loads nothing. */
export const SOURCES = Object.freeze([
  "google/spanner/v1/spanner.proto",
  "google/spanner/v1/transaction.proto",
  "google/spanner/v1/result_set.proto",
  "google/spanner/v1/type.proto",
  "google/spanner/v1/commit_response.proto",
  "google/spanner/admin/database/v1/spanner_database_admin.proto",
  "google/longrunning/operations.proto",
  "google/rpc/status.proto",
]);
/** The files of google/protobuf that protobufjs carries itself. */
const COMMON = ["descriptor", "empty", "struct", "timestamp"];

/** The calls the package makes, by service. */
export const CALLS = Object.freeze({
  "google.spanner.v1.Spanner": [
    "CreateSession",
    "DeleteSession",
    "ExecuteStreamingSql",
    "BeginTransaction",
    "Commit",
    "Rollback",
  ],
  "google.spanner.admin.database.v1.DatabaseAdmin": ["UpdateDatabaseDdl", "GetDatabaseDdl"],
  "google.longrunning.Operations": ["GetOperation", "CancelOperation"],
});

/** The fields that stay of each message, and every message that stays. */
export const KEPT = Object.freeze({
  "google.spanner.v1.CreateSessionRequest": ["database", "session"],
  "google.spanner.v1.Session": ["name", "creator_role"],
  "google.spanner.v1.DeleteSessionRequest": ["name"],
  "google.spanner.v1.ExecuteSqlRequest": [
    "session",
    "transaction",
    "sql",
    "params",
    "param_types",
    "seqno",
    "last_statement",
  ],
  "google.spanner.v1.BeginTransactionRequest": ["session", "options"],
  "google.spanner.v1.CommitRequest": ["session", "transaction_id"],
  "google.spanner.v1.CommitResponse": ["commit_timestamp"],
  "google.spanner.v1.RollbackRequest": ["session", "transaction_id"],
  "google.spanner.v1.PartialResultSet": ["metadata", "values", "chunked_value", "stats"],
  "google.spanner.v1.ResultSetMetadata": ["row_type"],
  "google.spanner.v1.ResultSetStats": ["row_count_exact"],
  "google.spanner.v1.Transaction": ["id"],
  "google.spanner.v1.TransactionSelector": ["single_use", "id"],
  "google.spanner.v1.TransactionOptions": ["read_write", "read_only"],
  "google.spanner.v1.TransactionOptions.ReadOnly": ["strong"],
  "google.spanner.v1.TransactionOptions.ReadWrite": [],
  "google.spanner.v1.Type": ["code", "array_element_type", "struct_type", "type_annotation", "proto_type_fqn"],
  "google.spanner.v1.StructType": ["fields"],
  "google.spanner.v1.StructType.Field": ["name", "type"],
  "google.spanner.admin.database.v1.UpdateDatabaseDdlRequest": ["database", "statements", "operation_id"],
  "google.spanner.admin.database.v1.GetDatabaseDdlRequest": ["database"],
  "google.spanner.admin.database.v1.GetDatabaseDdlResponse": ["statements"],
  "google.longrunning.Operation": ["name", "done", "error"],
  "google.longrunning.GetOperationRequest": ["name"],
  "google.longrunning.CancelOperationRequest": ["name"],
  "google.rpc.Status": ["code", "message"],
});

/** The enums that stay, whole. */
const KEPT_ENUMS = ["google.spanner.v1.TypeCode", "google.spanner.v1.TypeAnnotationCode"];

function loadProtos() {
  const root = new protobuf.Root();
  for (const name of COMMON) root.addJSON(protobuf.common.get(`google/protobuf/${name}.proto`).nested);
  for (const file of SOURCES) {
    protobuf.parse(readFileSync(path.join(SPANNER_PROTO_DIR, file), "utf8"), root, { keepCase: true });
  }
  return root;
}

function required(value, name) {
  if (value === undefined || value === null) {
    throw new Error(
      `The vendored protos hold no ${name}: review the lists in scripts/generate-spanner-descriptor.mjs.`,
    );
  }
  return value;
}

/** Leaves of `owner`, a message or a service, its members on `kept` alone. */
function cut(owner, members, kept) {
  const name = owner.fullName.slice(1);
  for (const member of kept) required(members[member], `${name}.${member}`);
  for (const oneof of owner.oneofsArray ?? []) {
    oneof.oneof = oneof.oneof.filter((member) => kept.includes(member));
    if (oneof.oneof.length === 0) owner.remove(oneof);
  }
  for (const member of Object.values(members)) if (!kept.includes(member.name)) owner.remove(member);
}

/** Removes from `space` what `keep` does not hold, and answers whether anything of it is left. */
function prune(space, keep) {
  for (const child of space.nestedArray) {
    const kept = child instanceof protobuf.Namespace && prune(child, keep);
    if (!kept && !keep.has(child)) space.remove(child);
  }
  return space.nestedArray.length > 0;
}

/** Drops the options of `object` and of all it holds: they are HTTP routes and notes for readers. */
function withoutOptions(object) {
  object.options = undefined;
  object.parsedOptions = undefined;
  const members = [object.nestedArray, object.fieldsArray, object.methodsArray].flatMap((list) => list ?? []);
  for (const member of members) withoutOptions(member);
  for (const oneof of object.oneofsArray ?? [])
    oneof.options = oneof.options?.proto3_optional ? oneof.options : undefined;
}

/**
 * What the package sends and reads of the protos, resolved, with the field names they spell.
 * @returns {import("protobufjs").INamespace}
 */
export function loadSpannerDescriptor() {
  const root = loadProtos();
  const keep = new Set([root.lookup("google.protobuf.Empty"), root.lookup("google.protobuf.Timestamp")]);
  for (const name of ["Struct", "Value", "ListValue", "NullValue"]) keep.add(root.lookup(`google.protobuf.${name}`));
  for (const [name, calls] of Object.entries(CALLS)) {
    const service = root.lookupService(name);
    cut(service, service.methods, calls);
    keep.add(service);
  }
  for (const [name, fields] of Object.entries(KEPT)) {
    const type = root.lookupType(name);
    cut(type, type.fields, fields);
    keep.add(type);
  }
  for (const name of KEPT_ENUMS) keep.add(root.lookupEnum(name));
  prune(root, keep);
  for (const space of root.nestedArray) withoutOptions(space);
  // A kept field whose type was pruned, or never vendored, fails here by its name.
  root.resolveAll();
  return root.toJSON({ keepComments: false });
}

/**
 * The committed module's text for `descriptor`. The literal is asserted to `fromJSON`'s parameter type rather than
 * annotated with it, because protobufjs 7.6.6's typings omit fields its own toJSON writes; the descriptor test proves
 * the runtime reading by loading it through `fromJSON`.
 * @param {import("protobufjs").INamespace} descriptor
 * @returns {string}
 */
export function renderSpannerDescriptor(descriptor) {
  return `// GENERATED FILE - do not edit. Run: node scripts/generate-spanner-descriptor.mjs
//
// Source: the protos of googleapis/googleapis vendored in this directory (README.md), cut to the calls and fields the
// package uses by scripts/generate-spanner-descriptor.mjs, run from the package's directory.
// tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const SPANNER_DESCRIPTOR = ${JSON.stringify(descriptor, null, 2)} as Parameters<typeof fromJSON>[0];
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
    console.error("Usage: node scripts/generate-spanner-descriptor.mjs");
    process.exit(2);
  }
  writeFileSync(SPANNER_DESCRIPTOR_FILE, renderSpannerDescriptor(loadSpannerDescriptor()));
  console.log("Wrote src/proto/descriptor.ts");
}
