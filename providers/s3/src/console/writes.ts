/**
 * Running a write command: what is there is read first, then one write is sent, and the answer says what changed and
 * what of it can be undone.
 *
 * THE LOOK COMES FIRST because the servers do not agree on what a write of a missing or misnamed target does, and none
 * of these is an error the write itself would show. Measured 2026-12-23: a delete of a missing key answers 204, and in
 * a versioned bucket adds a delete marker; Garage ignores a version id on a delete and deletes the object as it is now;
 * Ceph answers 204 for a version it does not hold; and only RustFS compares an If-None-Match on a copy. So a target
 * that is not there is refused, a version is proved to be there before its delete is sent, and a copy says whether it
 * replaced something. Between the look and the write another client may still change the object: the answer says what
 * the look saw. A look that fails ends the run, and its sentence says that nothing was written.
 *
 * A session that may not write holds no write client (`write-policy.ts`), so a command that came this far on one is
 * refused before anything is sent.
 */
import type { S3Operation, S3Surface } from "../client";
import { type S3ObjectName, S3ServerError } from "../errors";
import type { ObjectHead } from "../headers";
import { QueryError, RefusedBeforeSendError, S3Failure, withMore } from "../kinds";
import { shownName } from "../names";
import type { ObjectTag } from "../shapes";
import type { S3WriteClient } from "../write-client";
import type { S3WriteCommand } from "./commands";
import { S3_KEY_SCAN_MAX_COUNT } from "./constants";
import { namesLocalFile, s3FlagValue } from "./generators";
import { type S3RunContext, send } from "./run";

/** What a write answers: one row of what it wrote, or one per tag, and the sentences that say what it means. */
export interface S3WriteOutcome {
  readonly kind: "written";
  readonly fields: readonly string[];
  readonly rows: readonly Readonly<Record<string, string | number | boolean | null>>[];
  readonly notices: readonly string[];
}

const NOTHING_WRITTEN = "Nothing was written.";

export const S3_WRITE_SENTENCES = Object.freeze({
  noWriter: "This connection holds no client that writes, so nothing was sent.",
  bucketThere: (bucket: string): string => `The server already has bucket ${bucket}. ${NOTHING_WRITTEN}`,
  versionIgnored: (version: string, key: string, bucket: string): string =>
    `The server named no version when asked for version ${version} of ${key} in bucket ${bucket}, so it keeps none, and it could take the command for one about the object as it is now. ${NOTHING_WRITTEN}`,
  versionOther: (answered: string, version: string, key: string, bucket: string): string =>
    `The server answered with version ${answered} when asked for version ${version} of ${key} in bucket ${bucket}. ${NOTHING_WRITTEN}`,
  noVersion: (version: string, key: string, bucket: string, cut: boolean): string =>
    `${cut ? `The first ${S3_KEY_SCAN_MAX_COUNT.toLocaleString("en-US")} versions the server lists for ${key} in bucket ${bucket} hold no version ${version}, and it holds more` : `The server has no version ${version} of ${key} in bucket ${bucket}`}. ${NOTHING_WRITTEN}`,
});

/** A read made before a write: whatever ends it, nothing was written, and its sentence says so. */
async function look<T>(
  surface: S3Surface,
  operation: S3Operation,
  { call }: S3RunContext,
  request: () => Promise<T>,
): Promise<T> {
  try {
    return await send(surface, operation, call, request);
  } catch (error) {
    throw error instanceof S3Failure ? withMore(error, NOTHING_WRITTEN) : error;
  }
}

/**
 * What a HEAD finds: the object or version, "marker" for a delete marker, or null for a 404 that is not about the
 * bucket. A key whose latest version is a marker answers 404 and names it. For a marker asked for by its id RustFS, Silo
 * and MinIO answer 405; Ceph answers 404, as it does for a version it never had.
 */
export const headIfThere = (
  surface: S3Surface,
  { bucket, key, versionId }: S3ObjectName,
  context: S3RunContext,
): Promise<ObjectHead | "marker" | null> =>
  look(surface, "HeadObject", context, async () => {
    try {
      return await surface.client.headObject(bucket, key, context.call, versionId);
    } catch (error) {
      if (error instanceof S3ServerError) {
        if (error.deleteMarker === true && error.status === (versionId === undefined ? 404 : 405)) return "marker";
        if (error.status === 404 && error.code !== "NoSuchBucket") return null;
      }
      throw error;
    }
  });

/** The version id an answer names; "null" is the version S3 calls so, and what an answer that names none is about. */
const answeredVersion = (head: ObjectHead): string => head.versionId ?? "null";

/** Refuses a HEAD that answered for another version than the one `target` names. */
function requireVersion(head: ObjectHead, { bucket, key, versionId }: S3ObjectName): void {
  if (versionId === undefined || versionId === answeredVersion(head)) return;
  const [asked, k, b] = [shownName(versionId), shownName(key), shownName(bucket)];
  throw new QueryError(
    head.versioned
      ? S3_WRITE_SENTENCES.versionOther(shownName(answeredVersion(head)), asked, k, b)
      : S3_WRITE_SENTENCES.versionIgnored(asked, k, b),
  );
}

/** The object or version a command reads or changes, proved to be there. */
async function present(surface: S3Surface, target: S3ObjectName, context: S3RunContext): Promise<ObjectHead> {
  const { bucket, key, versionId } = target;
  const head = await look(surface, "HeadObject", context, () =>
    surface.client.headObject(bucket, key, context.call, versionId),
  );
  requireVersion(head, target);
  return head;
}

/**
 * The sentence that names the command to bring an object back, or nothing for a key the console takes in no `--key`,
 * since it begins as a local file's address does. A command line can spell every other one, since one named it.
 */
const bringBack = ({ key }: S3ObjectName, command: string, unless = "", what = "it"): string =>
  namesLocalFile(key) ? "" : ` To bring ${what} back, run ${command}${unless}.`;

/** The command that deletes one version of a key. */
const deleteVersionCommand = ({ bucket, key }: S3ObjectName, versionId: string): string =>
  `aws s3api delete-object ${s3FlagValue("--bucket", bucket)} ${s3FlagValue("--key", key)} ${s3FlagValue("--version-id", versionId)}`;

/** The command that writes one version of a key again as the object. */
const restoreCommand = ({ bucket, key }: S3ObjectName, versionId: string): string =>
  `aws s3api copy-object ${s3FlagValue("--bucket", bucket)} ${s3FlagValue("--key", key)} ${s3FlagValue("--copy-source", `${bucket}/${key}?versionId=${versionId}`)}`;

/** Where the versions of a key are, for an answer that does not say what is left. */
const listed = (what: string): string =>
  `aws s3api list-object-versions shows what is left ${what}, where the server lists versions.`;

/**
 * What became of an object deleted by its key alone. While versioning is suspended a write or a delete takes the place
 * of the version S3 calls "null", which no look at the key shows where a later version lies over it. An answer that
 * names neither a version nor a marker is a bucket's without versions, and Silo's for the version null of a suspended
 * one, whose earlier versions stay.
 */
function deleteNotice(target: S3ObjectName, head: ObjectHead, marker: string | null): string {
  const kept = head.versionId;
  if (marker === null)
    return kept === null
      ? `The object is deleted, for good unless the bucket keeps versions: the server named no delete marker. ${listed("there")}`
      : `The object is deleted. The server named no delete marker, although the object had version ${shownName(kept)}: ${listed("of it")}`;
  const undo = deleteVersionCommand(target, marker);
  if (marker !== "null")
    return `The object is deleted behind a delete marker, and its versions are kept.${bringBack(target, undo)}`;
  if (kept === null)
    return "The object is deleted for good: versioning is suspended on this bucket, and the delete marker replaced the version S3 calls null, which the object was. Versions written while versioning was on are kept.";
  const undone = bringBack(
    target,
    undo,
    ", unless it has been written again since: the command would delete that",
    "the object",
  );
  return `The object is deleted behind a delete marker, and its versions that have an id are kept. Versioning is suspended on this bucket, so the marker replaced its version null for good, if it had one.${undone}`;
}

/** Whether the version a delete names is an object or a delete marker, once it is proved to be there. */
async function versionToDelete(
  surface: S3Surface,
  target: Required<S3ObjectName>,
  context: S3RunContext,
): Promise<"version" | "marker"> {
  const { bucket, key, versionId } = target;
  const head = await headIfThere(surface, target, context);
  if (head === "marker") return "marker";
  if (head !== null) {
    requireVersion(head, target);
    return "version";
  }
  // A 404 may still be a marker, so the listing of the key's versions decides.
  const { entries, isTruncated } = await look(surface, "ListObjectVersions", context, () =>
    surface.client.listObjectVersions({ bucket, prefix: key, maxKeys: S3_KEY_SCAN_MAX_COUNT }, context.call),
  );
  const entry = entries.find((each) => each.key === key && (each.versionId ?? "null") === versionId);
  if (entry === undefined)
    throw new QueryError(
      S3_WRITE_SENTENCES.noVersion(shownName(versionId), shownName(key), shownName(bucket), isTruncated),
    );
  return entry.deleteMarker ? "marker" : "version";
}

async function deleteObject(
  surface: S3Surface,
  writer: S3WriteClient,
  { bucket, key, versionId }: S3ObjectName,
  context: S3RunContext,
): Promise<S3WriteOutcome> {
  const { call } = context;
  const target: S3ObjectName = { bucket, key, ...(versionId === undefined ? {} : { versionId }) };
  const row = (version: string | null, deleteMarker: boolean) => ({
    Bucket: bucket,
    Key: key,
    VersionId: version,
    DeleteMarker: deleteMarker,
  });
  const write = () => send(surface, "DeleteObject", call, () => writer.deleteObject(target, call));
  const answer = (rows: S3WriteOutcome["rows"], notice: string): S3WriteOutcome => ({
    kind: "written",
    fields: ["Bucket", "Key", "VersionId", "DeleteMarker"],
    rows,
    notices: [notice],
  });
  if (versionId === undefined) {
    const head = await present(surface, target, context);
    const result = await write();
    const marker = result.deleteMarker ? (result.versionId ?? "null") : null;
    return answer([row(marker, marker !== null)], deleteNotice(target, head, marker));
  }
  const what = await versionToDelete(surface, { bucket, key, versionId }, context);
  await write();
  return answer(
    [row(versionId, what === "marker")],
    what === "marker"
      ? "The delete marker is removed. If it was the latest, the version before it is the object again, where there is one and it is no delete marker."
      : "The version is deleted for good. If it was the latest, the version before it is the object now, where there is one and it is no delete marker.",
  );
}

/**
 * What writing `what` did to its name, `target`, a sentence each. `before` is what the name held: null for nothing,
 * "marker" where the object had been deleted. `versionId` is the new object's own; where it is "null", or the server
 * names none, the bucket may be suspended, and what was written then took the place of a version null that no look at the
 * key shows.
 */
export function writtenNotices(
  what: "copy" | "file",
  target: S3ObjectName,
  before: ObjectHead | "marker" | null,
  versionId: string | null,
): readonly string[] {
  const replaced =
    versionId === null || versionId === "null"
      ? [`Where versioning is suspended on this bucket, the ${what} replaced its version null for good, if it had one.`]
      : [];
  if (before === null)
    return [`The ${what} is written, and no object was there before it.`, ...(versionId === null ? [] : replaced)];
  if (before === "marker")
    return replaced.length === 0
      ? [`The ${what} is written over a delete marker, and the versions under it are kept.`]
      : [`The ${what} is written over a delete marker.`, ...replaced];
  const kept = (version: string): readonly string[] => {
    const undo = bringBack(target, restoreCommand(target, version)).trimStart();
    return [
      `The ${what} is written, and the object it replaced is kept as version ${shownName(version)}.`,
      ...(undo === "" ? [] : [undo]),
    ];
  };
  if (before.versionId !== null) return [...kept(before.versionId), ...replaced];
  // A HEAD that names the version "null" is of a bucket that has versions, and a new id for what was written says that it
  // still keeps them. The id alone says nothing: Garage keeps no version and gives every object one.
  if (before.versioned && replaced.length === 0) return kept("null");
  return [
    `The ${what} is written, and it replaced the object that was there, which is gone unless the bucket keeps versions.`,
  ];
}

async function copyObject(
  surface: S3Surface,
  writer: S3WriteClient,
  { source, bucket, key }: Extract<S3WriteCommand, { kind: "cp" | "copy-object" }>,
  context: S3RunContext,
): Promise<S3WriteOutcome> {
  await present(surface, source, context);
  const before = await headIfThere(surface, { bucket, key }, context);
  const { etag, lastModified, versionId } = await send(surface, "CopyObject", context.call, () =>
    writer.copyObject({ source, bucket, key }, context.call),
  );
  return {
    kind: "written",
    fields: ["Source", "SourceVersionId", "Destination", "VersionId", "ETag", "LastModified"],
    rows: [
      {
        Source: `s3://${source.bucket}/${source.key}`,
        SourceVersionId: source.versionId ?? null,
        Destination: `s3://${bucket}/${key}`,
        VersionId: versionId,
        ETag: etag ?? null,
        LastModified: lastModified ?? null,
      },
    ],
    notices: [writtenNotices("copy", { bucket, key }, before, versionId).join(" ")],
  };
}

const counted = (n: number, one: string, many: string): string =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

async function putObjectTagging(
  surface: S3Surface,
  writer: S3WriteClient,
  { bucket, key, versionId, tags }: Extract<S3WriteCommand, { kind: "put-object-tagging" }>,
  context: S3RunContext,
): Promise<S3WriteOutcome> {
  const { call } = context;
  const target: S3ObjectName = { bucket, key, ...(versionId === undefined ? {} : { versionId }) };
  if (versionId !== undefined) await present(surface, target, context);
  const before: readonly ObjectTag[] = await look(surface, "GetObjectTagging", context, () =>
    surface.client.getObjectTagging(bucket, key, call, versionId),
  );
  await send(surface, "PutObjectTagging", call, () => writer.putObjectTagging(target, tags, call));
  const previous = new Map(before.map((tag) => [tag.key, tag.value]));
  const named = new Set(tags.map((tag) => tag.key));
  const removed = before.filter((tag) => !named.has(tag.key));
  return {
    kind: "written",
    fields: ["Key", "Value", "Previous"],
    rows: [
      ...tags.map((tag) => ({ Key: tag.key, Value: tag.value, Previous: previous.get(tag.key) ?? null })),
      ...removed.map((tag) => ({ Key: tag.key, Value: null, Previous: tag.value })),
    ],
    notices: [
      tags.length === 0
        ? "The object has no tags now."
        : `The tag set is written: ${counted(tags.length, "tag", "tags")}.`,
      ...(removed.length === 0
        ? []
        : [
            `${counted(removed.length, "tag that was", "tags that were")} not in the command ${removed.length === 1 ? "is" : "are"} removed, and shown with no Value.`,
          ]),
    ],
  };
}

async function abortUpload(
  surface: S3Surface,
  writer: S3WriteClient,
  { bucket, key, uploadId }: Extract<S3WriteCommand, { kind: "abort-multipart-upload" }>,
  context: S3RunContext,
): Promise<S3WriteOutcome> {
  const { call } = context;
  const { parts, isTruncated } = await look(surface, "ListParts", context, () =>
    surface.client.listParts({ bucket, key, uploadId, maxParts: S3_KEY_SCAN_MAX_COUNT }, call),
  );
  await send(surface, "AbortMultipartUpload", call, () => writer.abortMultipartUpload({ bucket, key, uploadId }, call));
  const bytes = parts.reduce((sum, part) => sum + part.size, 0);
  const held = `${counted(parts.length, "part", "parts")} of ${counted(bytes, "byte", "bytes")}`;
  return {
    kind: "written",
    fields: ["Bucket", "Key", "UploadId", "Parts", "Bytes"],
    rows: [{ Bucket: bucket, Key: key, UploadId: uploadId, Parts: parts.length, Bytes: bytes }],
    notices: [
      `The upload is aborted, and ${isTruncated ? `more than the ${held} shown are` : `its ${held} ${parts.length === 1 ? "is" : "are"}`} deleted.`,
      "A part that was still being sent when the upload was aborted may be stored after it: if aws s3api list-parts still answers for this upload, abort it again.",
    ],
  };
}

/** Whether a HEAD says that the bucket is not there, rather than one the server read from the host name. */
const isMissingBucket = (error: unknown, bucket: string): boolean =>
  error instanceof S3ServerError &&
  (error.code === undefined
    ? error.status === 404
    : error.code === "NoSuchBucket" && (error.answeredBucket ?? bucket) === bucket);

async function makeBucket(
  surface: S3Surface,
  writer: S3WriteClient,
  bucket: string,
  context: S3RunContext,
): Promise<S3WriteOutcome> {
  const { call } = context;
  const there = await look(surface, "HeadBucket", context, async () => {
    try {
      await surface.client.headBucket(bucket, call);
      return true;
    } catch (error) {
      if (isMissingBucket(error, bucket)) return false;
      throw error;
    }
  });
  if (there) throw new QueryError(S3_WRITE_SENTENCES.bucketThere(shownName(bucket)));
  await send(surface, "CreateBucket", call, () => writer.createBucket(bucket, call));
  const { region } = surface.options;
  return {
    kind: "written",
    fields: ["Bucket", "Region"],
    rows: [{ Bucket: bucket, Region: region }],
    notices: ["The bucket is made."],
  };
}

async function removeBucket(
  surface: S3Surface,
  writer: S3WriteClient,
  bucket: string,
  context: S3RunContext,
): Promise<S3WriteOutcome> {
  const { call } = context;
  await look(surface, "HeadBucket", context, () => surface.client.headBucket(bucket, call));
  await send(surface, "DeleteBucket", call, () => writer.deleteBucket(bucket, call));
  return {
    kind: "written",
    fields: ["Bucket"],
    rows: [{ Bucket: bucket }],
    notices: ["The bucket is deleted, with any unfinished upload it held."],
  };
}

/** The outcome of one accepted write. */
export async function executeS3Write(
  surface: S3Surface,
  command: S3WriteCommand,
  context: S3RunContext,
): Promise<S3WriteOutcome> {
  const { writer } = surface;
  if (writer === null) throw new RefusedBeforeSendError(S3_WRITE_SENTENCES.noWriter);
  switch (command.kind) {
    case "rm":
    case "delete-object":
      return deleteObject(surface, writer, command, context);
    case "cp":
    case "copy-object":
      return copyObject(surface, writer, command, context);
    case "put-object-tagging":
      return putObjectTagging(surface, writer, command, context);
    case "abort-multipart-upload":
      return abortUpload(surface, writer, command, context);
    case "mb":
      return makeBucket(surface, writer, command.bucket, context);
    case "rb":
      return removeBucket(surface, writer, command.bucket, context);
  }
}
