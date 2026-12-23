/**
 * An object's stored bytes handed over as a file (`objects.content`, #154): `stat` is one HEAD, which states the size,
 * the file's name and type and the revision, and `read` one GET of exactly the range asked for, of exactly that
 * revision. The bytes are the stored ones: an object with Content-Encoding gzip is handed over as gzip.
 *
 * THE REVISION is how a read asks for the same bytes again, since it names no version. It is one of three texts:
 *
 *   etag:<etag>    the object as it is now, which the stat asked for with no version. In a versioned bucket too it is
 *                  read with no version id: naming one takes s3:GetObjectVersion, and a key that may preview the
 *                  object with s3:GetObject alone may save it. Replaced or deleted between two ranges, it is changed.
 *   version:<id>   the version the stat asked for. No write replaces a version, so it is read by that id.
 *   null:<etag>    the version S3 calls "null", which the stat asked for so. A write while versioning is suspended
 *                  replaces it in place, so its name alone is not its revision.
 *
 * An ETag goes back as If-Match, and every answer must carry the revision and the whole size the stat stated: a server
 * that does not compare the ETag is caught by the one its answer names. Measured 2026-12-23: RustFS, Silo, Garage and
 * Ceph answer 412 to another ETag. Only an answer that shows another object, or none, is changed; one that does not,
 * such as a proxy's page or a transfer cut on the way, is raised for what it is.
 *
 * A failure is worded as the Source tab words it (`errors.ts`). Where the object, or what the key may read of it, is
 * the reason, a stat answers `unavailable` with that sentence; every other failure, and any in the middle of a read,
 * is raised.
 */
import {
  CONTENT_TEXT_MAX,
  type ContentReadAnswer,
  type ContentReadRequest,
  type ContentStatAnswer,
} from "@libredb/provider-sdk/calls";
import type { ObjectBytes, S3CallOptions, S3Surface } from "./client";
import { S3_ERROR_SENTENCES, S3ServerError, versionMismatch } from "./errors";
import { awaitsRestore, type ObjectHead, readContentRange } from "./headers";
import { QueryError } from "./kinds";
import { shownName } from "./names";
import { cutText } from "./preview-cells";

export const S3_CONTENT_SENTENCES = Object.freeze({
  unstated:
    "The server sent no usable Content-Length, or no ETag that Studio can ask for these bytes by, so a change between two reads would go unseen and the object is not handed over.",
  notStated: "The revision is not one an object's stat answered, so nothing was read.",
  rangeIgnored:
    "The server ignored the range Studio asked for and sent the object from its start, so the object cannot be read in parts.",
  noContentRange:
    "The server answered a ranged read without a usable Content-Range, so Studio cannot place the bytes it received.",
  otherRange: "The server answered another range than the one Studio asked for, so nothing of it was taken.",
  noEtag:
    "The server sent no usable ETag with the object's bytes, so Studio cannot tell whether the object changed while it was read.",
  noVersion:
    "The server named no version with the object's bytes, so Studio cannot tell whether they are of the version asked for.",
  rangeRefused: "The server refused a range inside the size it stated for the version, so the version cannot be read.",
  otherSize: "The server's answer does not fit the size it stated for the object, so nothing of it was taken.",
});

const NO_VERSION_WAY = "save the object itself, not a version of it";

/** The object a content request names. */
interface S3Object {
  readonly bucket: string;
  readonly key: string;
}

/** What a read asks for its bytes by: an ETag, a version, or the ETag of the version S3 names "null". */
type Stated =
  { readonly etag: string; readonly versionId?: string } | { readonly etag?: undefined; readonly versionId: string };

/** An ETag that If-Match can carry in quotes within the transport's 1,024 bytes; a weak one, W/"...", never matches. */
export const ETAG = /^[\x21\x23-\x7e]{1,1022}$/;

/**
 * The object a HEAD answered as a revision, or undefined when it names no ETag to ask for it by again; `asked` is the
 * version the HEAD asked for, which `versionMismatch` has held its answer to.
 */
function revisionOf({ etag }: ObjectHead, asked: string | undefined): string | undefined {
  if (asked !== undefined && asked !== "null") return `version:${asked}`;
  if (etag === null || !ETAG.test(etag)) return undefined;
  return `${asked === undefined ? "etag" : "null"}:${etag}`;
}

/** A revision `revisionOf` wrote, read back; undefined for any other text. */
function statedBy(revision: string): Stated | undefined {
  const colon = revision.indexOf(":");
  const text = revision.slice(colon + 1);
  switch (revision.slice(0, Math.max(colon, 0))) {
    case "version":
      return text !== "" && text !== "null" ? { versionId: text } : undefined;
    case "null":
      return ETAG.test(text) ? { versionId: "null", etag: text } : undefined;
    case "etag":
      return ETAG.test(text) ? { etag: text } : undefined;
    default:
      return undefined;
  }
}

/**
 * The file name an object takes: its key's last segment that is not empty, cut to the contract's bound before its
 * extension, so the extension stays, where it has one that fits.
 */
export function contentFileName(key: string): string {
  // The address rules refuse an empty key and one that is slashes alone, so there is such a segment.
  const name = key.split("/").findLast((segment) => segment !== "") ?? key;
  const max = CONTENT_TEXT_MAX.fileName;
  if (name.length <= max) return name;
  const dot = name.lastIndexOf(".");
  // The name is past the bound, so no dot, and one that begins the name, leave an extension that does not fit.
  const extension = name.length - dot < max ? name.slice(dot) : "";
  return cutText(name, max - extension.length).text + extension;
}

/**
 * The type an extension names, for an object whose server names none. No type a browser runs is here, such as HTML, SVG
 * or XML: the name alone is no reason to hand one over as that.
 */
const MEDIA_TYPES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "text/plain": ["txt", "log"],
    "text/csv": ["csv"],
    "text/tab-separated-values": ["tsv", "tab"],
    "text/markdown": ["md", "markdown"],
    "application/json": ["json"],
    "application/x-ndjson": ["ndjson", "jsonl", "ldjson"],
    "application/yaml": ["yaml", "yml"],
    "application/vnd.apache.parquet": ["parquet", "parq", "pq"],
    "application/pdf": ["pdf"],
    "application/zip": ["zip"],
    "application/gzip": ["gz", "gzip", "tgz"],
    "application/x-tar": ["tar"],
    "image/png": ["png"],
    "image/jpeg": ["jpg", "jpeg"],
    "image/gif": ["gif"],
    "image/webp": ["webp"],
    "image/avif": ["avif"],
  }).flatMap(([type, extensions]) => extensions.map((extension) => [extension, type] as const)),
);

/** What a server says of an object that was stored with no type of its own. */
const GENERIC_TYPES: ReadonlySet<string> = new Set(["", "binary/octet-stream", "application/octet-stream"]);

/**
 * The object's stored Content-Type, or its extension's where that says nothing; null where neither says, and for a
 * stored one that reaches the contract's bound: the transport cuts a longer one there, so it may be a part of the type.
 */
export function contentMediaType(contentType: string | null, key: string): string | null {
  const stored = contentType ?? "";
  if (!GENERIC_TYPES.has(stored.split(";")[0].trim().toLowerCase()))
    return stored.length < CONTENT_TEXT_MAX.mediaType ? stored : null;
  const segment = key.slice(key.lastIndexOf("/") + 1);
  const dot = segment.lastIndexOf(".");
  return dot < 0 ? null : (MEDIA_TYPES.get(segment.slice(dot + 1).toLowerCase()) ?? null);
}

/** The statuses of a HEAD that say something of the object, or of what the key may read of it. */
const OBJECT_REFUSALS: ReadonlySet<number> = new Set([403, 404, 405]);

/** What a reader is about to take of `object`, or of its version `version`. */
export async function statS3Content(
  surface: S3Surface,
  { bucket, key }: S3Object,
  version: string | undefined,
  call: S3CallOptions,
): Promise<ContentStatAnswer> {
  let head: ObjectHead;
  try {
    head = await surface.client.headObject(bucket, key, call, version);
  } catch (error) {
    const failure = surface.fail(error, "HeadObject");
    // A wrong key pair and a skewed clock are 403 too, and are the connection's: neither is a QueryError.
    if (error instanceof S3ServerError && OBJECT_REFUSALS.has(error.status) && failure instanceof QueryError)
      return { unavailable: failure.message };
    throw failure;
  }
  const other =
    version === undefined ? undefined : versionMismatch(head, { bucket, key, versionId: version }, NO_VERSION_WAY);
  if (other !== undefined) throw new QueryError(other);
  if (awaitsRestore(head)) return { unavailable: S3_ERROR_SENTENCES.archived(shownName(key)) };
  const revision = revisionOf(head, version);
  if (head.size === null || revision === undefined) return { unavailable: S3_CONTENT_SENTENCES.unstated };
  return {
    size: head.size,
    revision,
    fileName: contentFileName(key),
    mediaType: contentMediaType(head.contentType, key),
  };
}

/** Whether a failed read says the stated revision is gone: its If-Match failed, or the object or version is deleted. */
function isGone(error: S3ServerError, { etag }: Stated): boolean {
  // By the status, since Garage sends a 412 with no body, and so with no code.
  if (error.status === 412) return etag !== undefined;
  // A delete marker where the stat stated an object; AWS documents its answer with no body, and so with no code.
  if (error.deleteMarker === true) return true;
  // Ceph answers NoSuchKey for a version it does not hold.
  return error.code === "NoSuchKey" || error.code === "NoSuchVersion";
}

/** The bytes of an answer of the stated revision, once it is the range asked for, of an object of the stated size. */
function rangeOf(
  { status, bytes, truncated, contentRange }: ObjectBytes,
  { etag }: Stated,
  { size, first, length }: { readonly size: number; readonly first: number; readonly length: number },
): ContentReadAnswer {
  if (status === 200) {
    if (length !== size) throw new QueryError(S3_CONTENT_SENTENCES.rangeIgnored);
    if (truncated || bytes.length !== size) throw new QueryError(S3_CONTENT_SENTENCES.otherSize);
    return { bytes };
  }
  const range = readContentRange(contentRange);
  if (range === undefined) throw new QueryError(S3_CONTENT_SENTENCES.noContentRange);
  if (range.total !== size) {
    if (etag === undefined) throw new QueryError(S3_CONTENT_SENTENCES.otherSize);
    return { changed: true };
  }
  if (range.first !== first || range.last !== first + length - 1 || truncated || bytes.length !== length)
    throw new QueryError(S3_CONTENT_SENTENCES.otherRange);
  return { bytes };
}

/**
 * One range of the revision `request` names, or that it can no longer be read. The host asks for no range of an empty
 * object and none that begins at or past the size (`checkContentRequest`), so there is a byte to ask for.
 */
export async function readS3Content(
  surface: S3Surface,
  { bucket, key }: S3Object,
  request: ContentReadRequest,
  call: S3CallOptions,
): Promise<ContentReadAnswer> {
  const stated = statedBy(request.revision);
  if (stated === undefined) throw new QueryError(S3_CONTENT_SENTENCES.notStated);
  const { size, offset: first } = request;
  const length = Math.min(request.length, size - first);
  let answer: ObjectBytes;
  try {
    answer = await surface.client.getObjectRange(
      {
        bucket,
        key,
        ...(stated.versionId === undefined ? {} : { versionId: stated.versionId }),
        ...(stated.etag === undefined ? {} : { ifMatch: stated.etag }),
        range: { first, last: first + length - 1 },
        maxBytes: length,
        // A server that ignores the range is cut here and refused by its own sentence, not read to the object's end.
        truncateAt: length,
      },
      call,
    );
  } catch (error) {
    if (error instanceof S3ServerError && isGone(error, stated)) return { changed: true };
    throw surface.fail(error, "GetObject");
  }
  if (answer.status === 416) {
    // A range inside the stated size: the object has grown shorter, which a version, never replaced, cannot.
    if (stated.etag !== undefined) return { changed: true };
    throw new QueryError(S3_CONTENT_SENTENCES.rangeRefused);
  }
  if (stated.etag === undefined) {
    if (answer.versionId === null) throw new QueryError(S3_CONTENT_SENTENCES.noVersion);
    const { versionId } = stated;
    const other = versionMismatch({ versionId: answer.versionId, versioned: true }, { bucket, key, versionId });
    if (other !== undefined) throw new QueryError(other);
  } else {
    if (answer.etag === null || !ETAG.test(answer.etag)) throw new QueryError(S3_CONTENT_SENTENCES.noEtag);
    if (answer.etag !== stated.etag) return { changed: true };
  }
  return rangeOf(answer, stated, { size, first, length });
}
