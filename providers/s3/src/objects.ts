/**
 * The S3 object surface: the `bucket` kind the tree lists, and the `object` kind the Keys
 * panel enumerates, each with a Source tab. No container level and no `relation` kind, so no connect-time inventory
 * read. A pinned connection counts and lists its one bucket with no request.
 *
 * The bucket Source document is seven parts over eleven reads, at most four in flight: Overview (the creation date, the
 * location and the versioning), Policy, Lifecycle, CORS, Protection (encryption, object lock and public access block),
 * Tags and Unfinished uploads. A read that fails says so in its own part, or in its own field of a part of several
 * reads, and the others still show; a setting the bucket does not have is a statement, not a failure. Only a server
 * that answers none of the reads fails the document. The reads have four fifths of the call's time, so one that hangs
 * leaves the call time to answer the rest. The policy is shown as the server sent it,
 * with no word on who may read the bucket: only the server's own evaluation knows that.
 * The object Source document checks the address and the pin first, then reads the HEAD (with its follow-up rule),
 * the tags only when the HEAD counts some, then the preview parts the provider supplies, and last the object's versions,
 * which are read of a deleted object too and not where the HEAD failed otherwise. The preview parts come first, because Studio opens the first
 * part, then Metadata and Versions. A refusal the user can act on becomes the part's sentence; a deadline, a cancel or
 * a closed connection fails the whole document.
 *
 * The kinds are the manifest's (`objects.objectKinds`): a kind the manifest does not declare is refused by name. Every
 * call reads metadata alone, each a GET or a HEAD: an object's body is read only by the preview parts.
 */
import {
  applySourceBound,
  type DatabaseObject,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import type { BucketSetting, S3SettingOperation } from "./bucket-settings";
import type { BucketListing, S3CallOptions, S3Operation, S3Surface } from "./client";
import { s3EndpointText } from "./connection-options";
import { s3PartsCommand, s3UploadsCommand, s3VersionPreview, s3VersionsCommand } from "./console/generators";
import {
  S3_BUCKET_SOURCE_CONCURRENCY,
  S3_KEY_SCAN_MAX_COUNT,
  S3_RESULT_MAX_ROWS,
  S3_SOURCE_UPLOADS_MAX,
  S3_SOURCE_VERSIONS_MAX,
} from "./constants";
import { S3ServerError } from "./errors";
import type { ObjectHead } from "./headers";
import {
  AuthenticationError,
  ConnectionError,
  DatabaseConfigError,
  QueryError,
  S3Failure,
  TimeoutError,
} from "./kinds";
import {
  bucketAddressRefusal,
  objectAddressRefusal,
  replacedKeysSentence,
  sourceAddressSentence,
  splitVirtualKey,
} from "./names";
import { parsesAsJson } from "./preview-detect";
import { reindentJson } from "./preview-text";
import type { UploadListing, VersionEntry, VersionListing } from "./shapes";
import { TransportError } from "./transport-failures";

/** The ids of the object kinds the manifest declares. */
export const S3_OBJECT_KIND_IDS: ReadonlySet<string> = new Set(
  manifest.engines[0].objects.objectKinds.map((kind) => kind.id),
);

export const S3_OBJECTS_LISTED_ELSEWHERE = "Objects are listed in the Keys panel and with aws s3 ls in the console.";

const S3_BUCKETS_SAMPLED_FROM = "the first 10,000 buckets this key may list";

/** The preview parts of one object, after its HEAD: the provider wires the object preview here. */
export type S3PreviewParts = (input: {
  readonly head: ObjectHead;
  readonly bucket: string;
  readonly key: string;
  readonly limit: number | undefined;
  readonly call: S3CallOptions;
}) => Promise<readonly ObjectSourcePart[]>;

/** A connection is one key space with no container level, so every object is addressed at the root. */
export function requireS3Root(container: readonly string[]): void {
  if (container.length !== 0)
    throw new QueryError(`An S3 connection has no container level; received ${JSON.stringify(container)}`);
}

function requireKind(kind: string): void {
  if (!S3_OBJECT_KIND_IDS.has(kind)) throw new QueryError(`S3 declares no object kind "${kind}"`);
}

/** Both kinds are addressed by one segment: a bucket's name, or an object's virtual key `<bucket>/<key>`. */
export function requirePath(path: readonly string[], kind: string): string {
  requireKind(kind);
  if (path.length !== 1) throw new QueryError(`An S3 "${kind}" path is [name], received ${JSON.stringify(path)}`);
  return path[0];
}

/** The sentence of a refusal a part shows; anything that is not a refusal fails the whole document. */
function refusedPart(surface: S3Surface, error: unknown, operation: S3Operation): string {
  const failure = surface.fail(error, operation);
  if (failure instanceof QueryError || failure instanceof AuthenticationError || failure instanceof DatabaseConfigError)
    return failure.message;
  throw failure;
}

/** A text part under the caller's bound. */
function textPart(
  id: string,
  label: string,
  text: string,
  how: { readonly language: "json" | "plaintext"; readonly origin: "stored" | "rendered" },
  limit: number | undefined,
): ObjectSourcePart {
  const bounded = applySourceBound(text, limit);
  return {
    id,
    label,
    text: bounded.text,
    language: how.language,
    form: "complete",
    origin: how.origin,
    ...(bounded.truncated === undefined ? {} : { truncated: bounded.truncated }),
  };
}

/** A JSON part rendered by Studio, under the caller's bound. */
function renderedJson(id: string, label: string, value: unknown, limit: number | undefined): ObjectSourcePart {
  return textPart(id, label, JSON.stringify(value, null, 2), { language: "json", origin: "rendered" }, limit);
}

async function bucketList(surface: S3Surface, call: S3CallOptions): Promise<BucketListing> {
  try {
    return await surface.client.listBuckets(call);
  } catch (error) {
    throw surface.fail(error, "ListBuckets");
  }
}

/** Pinned: 1 with no request. Unpinned: one ListBuckets; a sample when truncated; unavailable when refused. */
export async function countS3Objects(surface: S3Surface, call: S3CallOptions): Promise<Record<string, KindCount>> {
  if (surface.options.pinnedBucket !== undefined) return { bucket: { count: 1 } };
  try {
    const listing = await surface.client.listBuckets(call);
    const count = listing.buckets.length;
    return { bucket: listing.truncated ? { count, sampledFrom: S3_BUCKETS_SAMPLED_FROM } : { count } };
  } catch (error) {
    const failure = surface.fail(error, "ListBuckets");
    if (failure instanceof QueryError && error instanceof S3ServerError && error.status === 403)
      return { bucket: { unavailable: failure.message } };
    throw failure;
  }
}

/**
 * One row per bucket; the object kind is refused by name, as it is listed in the Keys panel. A row has no `status`:
 * Studio draws one as a warning, and a creation date is none. The bucket's Source shows it.
 */
export async function listS3Objects(surface: S3Surface, kind: string, call: S3CallOptions): Promise<DatabaseObject[]> {
  if (kind === "object") throw new QueryError(S3_OBJECTS_LISTED_ELSEWHERE);
  requireKind(kind);
  const pin = surface.options.pinnedBucket;
  if (pin !== undefined) return [{ path: [pin], name: pin, kind: "bucket" }];
  const listing = await bucketList(surface, call);
  return listing.buckets.map((bucket) => ({ path: [bucket.name], name: bucket.name, kind: "bucket" }));
}

export function describeS3Object(path: readonly string[], kind: string): ObjectDetail {
  requirePath(path, kind);
  return { path: [...path], columns: [], indexes: [], foreignKeys: [] };
}

export function describeS3Objects(kind: string): ObjectDetailBatch {
  requireKind(kind);
  return { details: [] };
}

/** What one read of a Source page answered: its value, or the sentence of why there is none. */
type Answer<T> = { readonly value: T } | { readonly unavailable: string };

const NOT_SENT = "Studio did not ask for this: the reads before it used the time this page has.";

/** The time of a page's reads that may fail alone: four fifths of the call's, so one that hangs leaves the page time to answer. */
class PageTime {
  readonly timeoutMs: number;
  readonly isUp: AbortSignal;

  constructor(
    private readonly surface: S3Surface,
    private readonly outer: S3CallOptions,
  ) {
    this.timeoutMs = Math.ceil(surface.timeoutMs * 0.8);
    this.isUp = AbortSignal.timeout(this.timeoutMs);
  }

  /** Whether the reads have no time left, while the call itself goes on. */
  get spent(): boolean {
    return this.isUp.aborted && !this.outer.signal.aborted;
  }

  /** The call a read is made with: the outer one, ended when the time is up or `stop` aborts. */
  call(...stop: readonly AbortSignal[]): S3CallOptions {
    return { deadline: this.outer.deadline, signal: AbortSignal.any([this.outer.signal, this.isUp, ...stop]) };
  }

  /**
   * The failure whose sentence a part shows for a failed read, and whether the server answered nothing: any answer of
   * the server, one it cut short, a connection lost, and a read past its time. The call's own end (a cancel, a closed
   * connection, its deadline) and a defect fail the whole document.
   */
  failure(error: unknown, operation: S3Operation): { readonly failure: Error; readonly unanswered: boolean } {
    if (this.outer.signal.aborted) throw this.surface.fail(error, operation);
    const failure = this.surface.fail(error, operation, this.timeoutMs);
    const lost = error instanceof TransportError && error.kind !== "redirect" && !error.truncated;
    if (failure instanceof TimeoutError || (lost && failure instanceof ConnectionError))
      return { failure, unanswered: true };
    if (failure instanceof S3Failure) return { failure, unanswered: false };
    throw failure;
  }
}

/** The reads of one bucket's Source: each is added, then `run` sends them, and `answer` hands one's outcome over. */
class BucketReads {
  private readonly reads: (() => Promise<void>)[] = [];
  private readonly time: PageTime;
  /** Ends the reads still in flight once the document has failed; a read begun after it sends nothing. */
  private readonly stop = new AbortController();
  private readonly call: S3CallOptions;
  /** The reads the server answered nothing to, by their place: the failure, or undefined for one never sent. */
  private readonly unanswered = new Map<number, Error | undefined>();

  constructor(surface: S3Surface, outer: S3CallOptions) {
    this.time = new PageTime(surface, outer);
    this.call = this.time.call(this.stop.signal);
  }

  add<T>(operation: S3Operation, read: (call: S3CallOptions) => Promise<T>): () => Answer<T> {
    let answer: Answer<T> | undefined;
    const place = this.reads.length;
    this.reads.push(async () => {
      if (this.time.spent) {
        this.unanswered.set(place, undefined);
        answer = { unavailable: NOT_SENT };
        return;
      }
      try {
        answer = { value: await read(this.call) };
      } catch (error) {
        const { failure, unanswered } = this.time.failure(error, operation);
        if (unanswered) this.unanswered.set(place, failure);
        answer = { unavailable: failure.message };
      }
    });
    return () => answer as Answer<T>;
  }

  /**
   * Sends the reads in the order they were added, at most `S3_BUCKET_SOURCE_CONCURRENCY` in flight. A server that
   * answered none of them fails the document with the failure of the first.
   */
  async run(): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < this.reads.length) {
        const read = this.reads[next];
        next += 1;
        // oxlint-disable-next-line no-await-in-loop -- one worker reads one setting at a time; the workers run side by side.
        await read();
      }
    };
    try {
      await Promise.all(Array.from({ length: S3_BUCKET_SOURCE_CONCURRENCY }, worker));
    } finally {
      this.stop.abort();
    }
    if (this.unanswered.size === this.reads.length) throw this.unanswered.get(0);
  }
}

/** `answer` as the fields of a part: what `fields` makes of its value, or its sentence under `<name>_unavailable`. */
function fieldsOf<T>(name: string, answer: Answer<T>, fields: (value: T) => object): object {
  return "value" in answer ? fields(answer.value) : { [`${name}_unavailable`]: answer.unavailable };
}

/** The creation date of one bucket, which only ListBuckets answers, or the sentence for its absence. */
function creationFields(listing: BucketListing, bucket: string): object {
  const listed = listing.buckets.find((one) => one.name === bucket);
  if (listed === undefined)
    return {
      created_unavailable: listing.truncated
        ? `This bucket is not among ${S3_BUCKETS_SAMPLED_FROM}, the most Studio reads.`
        : "The server's bucket list does not name this bucket.",
    };
  return listed.created === undefined
    ? { created_unavailable: "The server's bucket list gives no creation date for this bucket." }
    : { created: listed.created };
}

/** A part of one read: its value as `part` writes it, the statement that the bucket has none, or why it was not read. */
function settingPart<T>(
  id: string,
  label: string,
  answer: Answer<T | null>,
  none: string,
  part: (value: T) => ObjectSourcePart,
): ObjectSourcePart {
  if ("unavailable" in answer) return { id, label, unavailable: answer.unavailable };
  return answer.value === null ? { id, label, unavailable: none, statement: true } : part(answer.value);
}

/** The policy, laid out by a pass that only moves whitespace; one that is not JSON is shown as the text it is. */
function policyPart(policy: string, limit: number | undefined): ObjectSourcePart {
  if (!parsesAsJson(policy))
    return textPart("policy", "Policy", policy, { language: "plaintext", origin: "stored" }, limit);
  const laidOut = reindentJson(policy, SOURCE_CHARACTER_LIMIT) ?? policy;
  const origin = laidOut === policy ? "stored" : "rendered";
  return textPart("policy", "Policy", laidOut, { language: "json", origin }, limit);
}

/** How long ago `then` was, in whole units of the largest that fits; a clock ahead of the server's reads as now. */
function ageText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const [n, unit] =
    minutes >= 1_440
      ? [Math.floor(minutes / 1_440), "day"]
      : minutes >= 60
        ? [Math.floor(minutes / 60), "hour"]
        : [minutes, "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** What every list of uploads says: on MinIO and Silo neither an empty one nor a long one proves that it is complete. */
const UPLOADS_SINCE_START =
  "MinIO and Silo list only those started since the server last started: in the console, list-multipart-uploads with a whole key as --prefix finds an older one.";
const NO_UPLOADS_LISTED = `The server lists no unfinished uploads in this bucket. ${UPLOADS_SINCE_START}`;

/** The unfinished uploads, the oldest first: those are the ones forgotten. One without a readable start time is last. */
function uploadsPart(
  { uploads, isTruncated }: UploadListing,
  bucket: string,
  limit: number | undefined,
  now: number,
): ObjectSourcePart {
  const startedAt = uploads.map((upload) => ({ upload, at: Date.parse(upload.initiated ?? "") }));
  const dated = startedAt.filter(({ at }) => !Number.isNaN(at)).toSorted((a, b) => a.at - b.at);
  const undated = startedAt.filter(({ at }) => Number.isNaN(at));
  const listed = `${uploads.length} unfinished upload${uploads.length === 1 ? "" : "s"}`;
  const past = uploads.length > S3_SOURCE_UPLOADS_MAX;
  const last =
    undated.length === 1
      ? "has no start time Studio can read, and it comes"
      : "have no start time Studio can read, and they come";
  const note = [
    !past
      ? undefined
      : undated.length === 0
        ? `These are the oldest ${S3_SOURCE_UPLOADS_MAX} of the ${listed} the server lists.`
        : `These are ${S3_SOURCE_UPLOADS_MAX} of the ${listed} the server lists, the oldest first; ${undated.length} of the ${uploads.length} ${last} last.`,
    isTruncated ? `The server listed ${listed} and has more, so an older one may be missing here.` : undefined,
    past || isTruncated ? `The console lists up to ${S3_RESULT_MAX_ROWS}: ${s3UploadsCommand(bucket)}` : undefined,
    replacedKeysSentence(uploads.map(({ key }) => key)),
    UPLOADS_SINCE_START,
  ];
  return renderedJson(
    "uploads",
    "Unfinished uploads",
    {
      bucket,
      list_parts_with: s3PartsCommand(bucket),
      uploads: [...dated, ...undated].slice(0, S3_SOURCE_UPLOADS_MAX).map(({ upload, at }) => ({
        key: upload.key,
        upload_id: upload.uploadId,
        started: upload.initiated ?? null,
        age: Number.isNaN(at) ? null : ageText(now - at),
      })),
      note: note.filter((sentence) => sentence !== undefined).join(" "),
    },
    limit,
  );
}

async function bucketSource(
  surface: S3Surface,
  bucket: string,
  limit: number | undefined,
  call: S3CallOptions,
  now: () => number,
): Promise<ObjectSourceDocument> {
  if (bucketAddressRefusal(bucket) !== undefined)
    throw new QueryError(sourceAddressSentence("bucket-pattern", { bucket, key: "" }));
  const pin = surface.options.pinnedBucket;
  if (pin !== undefined && bucket !== pin)
    throw new QueryError(sourceAddressSentence("outside-pin", { bucket, key: "", pin }));
  const { client } = surface;
  const reads = new BucketReads(surface, call);
  // A pinned connection promises never to list the other buckets, so it sends nothing and says nothing.
  const listing = pin === undefined ? reads.add("ListBuckets", (own) => client.listBuckets(own)) : undefined;
  const location = reads.add("GetBucketLocation", (own) => client.getBucketLocation(bucket, own));
  const versioning = reads.add("GetBucketVersioning", (own) => client.getBucketVersioning(bucket, own));
  const policy = reads.add("GetBucketPolicy", (own) => client.getBucketPolicy(bucket, own));
  const setting = (operation: S3SettingOperation) =>
    reads.add(operation, (own) => client.getBucketSetting(operation, bucket, own));
  const lifecycle = setting("GetBucketLifecycleConfiguration");
  const cors = setting("GetBucketCors");
  const encryption = setting("GetBucketEncryption");
  const objectLock = setting("GetObjectLockConfiguration");
  const publicAccessBlock = setting("GetPublicAccessBlock");
  const tags = reads.add("GetBucketTagging", async (own) => {
    const listed = await client.getBucketTagging(bucket, own);
    // A list, as the AWS CLI prints it: RustFS and Ceph keep a tag key that is given twice.
    return listed.length === 0 ? null : listed.map((tag) => ({ Key: tag.key, Value: tag.value }));
  });
  const uploads = reads.add("ListMultipartUploads", async (own) => {
    const listing = await client.listMultipartUploads({ bucket, prefix: "", maxUploads: S3_KEY_SCAN_MAX_COUNT }, own);
    return listing.uploads.length === 0 && !listing.isTruncated ? null : listing;
  });
  await reads.run();

  const signing = surface.options.region;
  const overview = {
    bucket,
    endpoint: s3EndpointText(surface.options),
    signing_region: signing,
    pinned: pin === bucket,
    ...(listing === undefined ? {} : fieldsOf("created", listing(), (value) => creationFields(value, bucket))),
    ...fieldsOf("location", location(), (reported) => ({
      location: reported,
      location_note:
        reported === signing
          ? null
          : `Requests to this bucket are signed for ${signing}; the bucket reports ${reported}.`,
    })),
    ...fieldsOf("versioning", versioning(), (state) => ({
      versioning: state.status ?? "never enabled",
      mfa_delete: state.mfaDelete,
    })),
  };
  const protection = (name: string, answer: Answer<BucketSetting | null>): object =>
    fieldsOf(name, answer, (value) => ({ [name]: value ?? "not configured" }));
  const json = (id: string, label: string) => (value: object) => renderedJson(id, label, value, limit);
  return {
    path: [bucket],
    kind: "bucket",
    parts: [
      renderedJson("overview", "Overview", overview, limit),
      settingPart("policy", "Policy", policy(), "This bucket has no policy.", (text) => policyPart(text, limit)),
      settingPart(
        "lifecycle",
        "Lifecycle",
        lifecycle(),
        "This bucket has no lifecycle rules.",
        json("lifecycle", "Lifecycle"),
      ),
      settingPart("cors", "CORS", cors(), "This bucket has no CORS rules.", json("cors", "CORS")),
      renderedJson(
        "protection",
        "Protection",
        {
          ...protection("encryption", encryption()),
          ...protection("object_lock", objectLock()),
          ...protection("public_access_block", publicAccessBlock()),
        },
        limit,
      ),
      settingPart("tags", "Tags", tags(), "This bucket has no tags.", json("tags", "Tags")),
      settingPart("uploads", "Unfinished uploads", uploads(), NO_UPLOADS_LISTED, (listing) =>
        uploadsPart(listing, bucket, limit, now()),
      ),
    ],
  };
}

/** The version rows newest first: the latest one, then by date, and in the server's order where dates are equal. */
function newestFirst(entries: readonly VersionEntry[]): readonly VersionEntry[] {
  const time = (entry: VersionEntry): number => Date.parse(entry.lastModified ?? "") || 0;
  return entries.toSorted((a, b) => Number(b.isLatest) - Number(a.isLatest) || time(b) - time(a));
}

/**
 * Whether the server refused the listing: the request is one it does not take or the key may not send, as 400, 403, 405
 * and 501 say. An answer that is not S3's is no refusal of the server, whatever its status.
 */
function refusesVersions(error: unknown): boolean {
  return error instanceof S3ServerError && error.problem === undefined && [400, 403, 405, 501].includes(error.status);
}

/** The object whose page is written, the page's bound and the time its reads have. */
interface ObjectPage {
  readonly surface: S3Surface;
  readonly bucket: string;
  readonly key: string;
  readonly limit: number | undefined;
  readonly time: PageTime;
}

/**
 * The versions and delete markers of exactly one key. ListObjectVersions takes a prefix, and a key sorts before every
 * longer key that starts with it, so one page one entry past the bound holds them all or shows that there are more.
 *
 * `named` is whether the HEAD named a version. One that names none may still have older versions: written while
 * versioning was suspended, or before it was enabled, its HEAD says nothing on MinIO, Silo and Ceph. The part is then
 * there only when the listing holds more than the object itself, and a refusal to list says nothing, as a server that
 * keeps no versions refuses it too. A failure is no refusal, and is always said.
 */
async function versionsPart(
  { surface, bucket, key, limit, time }: ObjectPage,
  named: boolean,
): Promise<readonly ObjectSourcePart[]> {
  const part = { id: "versions", label: "Versions" };
  if (time.spent) return [{ ...part, unavailable: NOT_SENT }];
  let listing: VersionListing;
  try {
    listing = await surface.client.listObjectVersions(
      { bucket, prefix: key, maxKeys: S3_SOURCE_VERSIONS_MAX + 1 },
      time.call(),
    );
  } catch (error) {
    const { failure } = time.failure(error, "ListObjectVersions");
    return named || !refusesVersions(error) ? [{ ...part, unavailable: failure.message }] : [];
  }
  const own = newestFirst(listing.entries.filter((entry) => entry.key === key));
  if (!named && own.every((entry) => entry.isLatest && entry.versionId === "null")) return [];
  const shown = own.slice(0, S3_SOURCE_VERSIONS_MAX);
  const more = own.length > shown.length || (listing.isTruncated && listing.entries.at(-1)?.key === key);
  const preview = s3VersionPreview(bucket, key);
  const all = s3VersionsCommand(bucket, key);
  const document = {
    bucket,
    key,
    ...(preview === undefined ? {} : { read_one_with: preview }),
    versions: shown.map((entry) => ({
      version_id: entry.versionId,
      latest: entry.isLatest,
      delete_marker: entry.deleteMarker,
      last_modified: entry.lastModified ?? null,
      size_bytes: entry.deleteMarker ? null : entry.size,
      etag: entry.etag ?? null,
      storage_class: entry.deleteMarker ? null : (entry.storageClass ?? null),
    })),
    ...(more
      ? {
          note: `These are the newest ${shown.length} versions.${all === undefined ? "" : ` The console lists up to ${S3_RESULT_MAX_ROWS}: ${all}`}`,
        }
      : {}),
  };
  return [renderedJson(part.id, part.label, document, limit)];
}

/**
 * The bucket and key a virtual key names. An address Studio does not open and a bucket outside the pin are refused
 * before any request.
 */
export function objectAddress(
  virtualKey: string,
  pin: string | undefined,
): { readonly bucket: string; readonly key: string } {
  const { bucket, key } = splitVirtualKey(virtualKey);
  const verdict = objectAddressRefusal(bucket, key);
  if (verdict !== undefined) throw new QueryError(sourceAddressSentence(verdict, { bucket, key }));
  if (pin !== undefined && bucket !== pin)
    throw new QueryError(sourceAddressSentence("outside-pin", { bucket, key, pin }));
  return { bucket, key };
}

async function objectSource(
  surface: S3Surface,
  virtualKey: string,
  limit: number | undefined,
  call: S3CallOptions,
  previewParts: S3PreviewParts,
): Promise<ObjectSourceDocument> {
  const { bucket, key } = objectAddress(virtualKey, surface.options.pinnedBucket);
  const page: ObjectPage = { surface, bucket, key, limit, time: new PageTime(surface, call) };
  let head: ObjectHead;
  try {
    head = await surface.client.headObject(bucket, key, call);
  } catch (error) {
    const refused = { id: "metadata", label: "Metadata", unavailable: refusedPart(surface, error, "HeadObject") };
    const deleted = error instanceof S3ServerError && error.status === 404 && error.deleteMarker === true;
    return {
      path: [virtualKey],
      kind: "object",
      parts: deleted ? [refused, ...(await versionsPart(page, true))] : [refused],
    };
  }
  // A list, as the AWS CLI prints it: Ceph keeps an object's tag key that is given twice.
  let tags: readonly { readonly Key: string; readonly Value: string }[] | null = head.taggingCount === 0 ? [] : null;
  let tagsUnavailable: string | undefined;
  if (head.taggingCount !== null && head.taggingCount > 0) {
    try {
      const listed = await surface.client.getObjectTagging(bucket, key, call);
      tags = listed.map((tag) => ({ Key: tag.key, Value: tag.value }));
    } catch (error) {
      tagsUnavailable = refusedPart(surface, error, "GetObjectTagging");
    }
  }
  const metadata = renderedJson(
    "metadata",
    "Metadata",
    {
      bucket,
      key,
      size_bytes: head.size,
      etag: head.etag,
      multipart_parts: head.partsFromEtag,
      last_modified: head.lastModified,
      content_type: head.contentType,
      content_encoding: head.contentEncoding,
      storage_class: head.storageClass,
      version_id: head.versionId,
      server_side_encryption: head.serverSideEncryption,
      restore: head.restore,
      archive_status: head.archiveStatus,
      tags,
      ...(tagsUnavailable === undefined ? {} : { tags_unavailable: tagsUnavailable }),
      user_metadata: head.userMetadata,
      missing_user_metadata: head.missingMetadata,
      metadata_cut: head.headersCut,
    },
    limit,
  );
  const preview = await previewParts({ head, bucket, key, limit, call });
  const parts: [ObjectSourcePart, ...ObjectSourcePart[]] = [metadata];
  parts.unshift(...preview);
  parts.push(...(await versionsPart(page, head.versioned)));
  return { path: [virtualKey], kind: "object", parts };
}

export async function readS3ObjectSource(
  surface: S3Surface,
  path: readonly string[],
  kind: string,
  limit: number | undefined,
  call: S3CallOptions,
  previewParts: S3PreviewParts,
  now: () => number,
): Promise<ObjectSourceDocument> {
  const name = requirePath(path, kind);
  return kind === "bucket"
    ? bucketSource(surface, name, limit, call, now)
    : objectSource(surface, name, limit, call, previewParts);
}
