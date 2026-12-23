/**
 * Running an accepted S3 console command over the package's client.
 *
 * It calls only the `S3Client` methods the client defines and adds no request field: ListObjectsV2 reads on page by
 * page, asking each page for exactly the rows still wanted, so it never cuts inside a page and its next token is the
 * service's own; `ls --summarize` reads on past the rows it keeps, to count them; `find` reads whole pages and keeps
 * the objects that match; ListBuckets and the listings of versions, unfinished uploads and parts are one request each; every other read is one request;
 * `preview` is a HEAD, then the preview engine over the package's adapter; `presign` is a HEAD, then a link signed here
 * (`../presign.ts`). Every request runs under the run's one call (its
 * signal and deadline), and every failure of the client passes through `surface.fail` with its operation, so every
 * error sentence is the error table's (`errors.ts`).
 */
import type { S3CallOptions, S3Operation, S3Surface } from "../client";
import { s3EndpointText } from "../connection-options";
import { objectPath } from "../encoding";
import { S3_ERROR_SENTENCES } from "../errors";
import { awaitsRestore, type ObjectHead } from "../headers";
import { QueryError, RefusedBeforeSendError } from "../kinds";
import { shownName } from "../names";
import { previewObject } from "../preview";
import { linkKeys, presignedGet } from "../presign";
import { rangeReader, toPreviewHead } from "../preview-adapter";
import type { ListedObject, ObjectListing } from "../shapes";
import { type ParsedS3Command, S3_BUCKET_SETTING_OPERATIONS, type S3ConsoleCommand } from "./commands";
import { S3_KEY_SCAN_MAX_COUNT, S3_MAX_PAGES_PER_RUN } from "./constants";
import { nameMatcher } from "./name-pattern";
import type { S3ListedEntry, S3Outcome, S3RunStop, S3SummaryStop } from "./results";
import type { S3ResumeToken } from "./token";

export const S3_REPEATED_TOKEN_SENTENCE =
  "The server sent the same next token twice, so reading on would repeat a page: Studio stopped. Report this to the server's maintainers.";

/** The preview's seams, replaceable in tests; the defaults are the package's adapter and the preview engine. */
export interface S3ExecuteDeps {
  readonly previewObject: typeof previewObject;
  readonly toPreviewHead: typeof toPreviewHead;
  readonly rangeReader: typeof rangeReader;
}

const DEFAULT_DEPS: S3ExecuteDeps = { previewObject, toPreviewHead, rangeReader };

export interface S3RunContext {
  /** The run's signal (cancel and session end) and its one deadline, the connection's query timeout. */
  readonly call: S3CallOptions;
  /** The connection's Bucket field: bucket listings answer it with no request. */
  readonly pinnedBucket?: string;
  /**
   * The clock the deadline is written on, in epoch milliseconds: `find --newer-than` counts an age back from it, and
   * `presign` dates a link by it.
   */
  readonly now: () => number;
}

/** One client operation: nothing is sent once the run is cancelled, and any failure is the surface's. */
async function send<T>(
  surface: S3Surface,
  operation: S3Operation,
  call: S3CallOptions,
  request: () => Promise<T>,
): Promise<T> {
  try {
    call.signal.throwIfAborted();
    return await request();
  } catch (error) {
    throw surface.fail(error, operation);
  }
}

async function listBuckets(
  surface: S3Surface,
  prefix: string | undefined,
  maxItems: number,
  context: S3RunContext,
): Promise<S3Outcome> {
  const wanted = prefix ?? "";
  if (context.pinnedBucket !== undefined) {
    const buckets = context.pinnedBucket.startsWith(wanted) ? [{ name: context.pinnedBucket }] : [];
    return { kind: "buckets", buckets, cut: false, truncated: false, invalidNames: 0, pinned: context.pinnedBucket };
  }
  const listing = await send(surface, "ListBuckets", context.call, () => surface.client.listBuckets(context.call));
  const matching = listing.buckets.filter((bucket) => bucket.name.startsWith(wanted));
  return {
    kind: "buckets",
    buckets: matching.slice(0, maxItems),
    cut: matching.length > maxItems,
    truncated: listing.truncated,
    invalidNames: listing.invalidNames.filter((name) => name.startsWith(wanted)).length,
  };
}

interface ObjectRun {
  readonly bucket: string;
  readonly prefix: string;
  readonly delimiter: boolean;
  readonly maxItems: number;
  readonly pageSize: number;
  readonly resume?: S3ResumeToken;
  /** Whether the run counts every object of the listing, past the last row it keeps (`ls --summarize`). */
  readonly summarize?: boolean;
}

/** One listing page, with what the page after it is asked with: absent on the server's last page. */
interface S3Page {
  readonly page: ObjectListing;
  readonly nextToken?: string;
}

/**
 * A listing's pages one after another: a next token already used, the starting token included, fails the run, since
 * reading on would repeat a page.
 */
function pageReader(
  surface: S3Surface,
  listing: { readonly bucket: string; readonly prefix: string; readonly delimiter: boolean },
  start: string | undefined,
  context: S3RunContext,
): (maxKeys: number) => Promise<S3Page> {
  const used = new Set<string>(start === undefined ? [] : [start]);
  let token = start;
  return async (maxKeys) => {
    const request = {
      bucket: listing.bucket,
      prefix: listing.prefix,
      ...(listing.delimiter ? { delimiter: "/" as const } : {}),
      maxKeys,
      ...(token === undefined ? {} : { continuationToken: token }),
    };
    const page = await send(surface, "ListObjectsV2", context.call, () =>
      surface.client.listObjectsV2(request, context.call),
    );
    if (!page.isTruncated) return { page };
    const nextToken = page.nextToken as string;
    if (used.has(nextToken)) throw new QueryError(S3_REPEATED_TOKEN_SENTENCE);
    used.add(nextToken);
    token = nextToken;
    return { page, nextToken };
  };
}

/** Whether a run that reads on for as long as it may has used four fifths of its time, so what it read is still shown. */
function timeKeeper(context: S3RunContext): () => boolean {
  const until = context.now() + (context.call.deadline - context.now()) * 0.8;
  return () => context.now() >= until;
}

/**
 * A ListObjectsV2 run: each page asks for min(page size, rows still wanted), plus the truncate amount on
 * a CLI token's first page, whose first N objects and every folder are dropped, as the AWS CLI resumes. It stops at
 * the rows wanted, at the server's last page or after the page cap. A summarizing run reads on past the rows wanted,
 * whole pages up to the same cap or four fifths of its time, and counts what it reads without keeping it.
 */
async function listObjects(surface: S3Surface, run: ObjectRun, context: S3RunContext): Promise<S3Outcome> {
  const entries: S3ListedEntry[] = [];
  const timeIsUp = timeKeeper(context);
  const read = pageReader(surface, run, run.resume?.continuationToken, context);
  let skip = run.resume?.truncateAmount ?? 0;
  let requests = 0;
  let undecodable = 0;
  let stop: S3RunStop = "complete";
  let nextToken: string | undefined;
  for (;;) {
    const maxKeys = Math.min(run.pageSize, run.maxItems - entries.length + skip);
    // oxlint-disable-next-line no-await-in-loop -- each page starts after the continuation token of the page before it.
    const answer = await read(maxKeys);
    const { page } = answer;
    ({ nextToken } = answer);
    requests += 1;
    undecodable += page.undecodable;
    if (skip > 0) {
      for (const object of page.keys.slice(skip)) entries.push({ kind: "object", object });
      skip = 0;
    } else {
      for (const prefix of page.prefixes) entries.push({ kind: "prefix", prefix });
      for (const object of page.keys) entries.push({ kind: "object", object });
    }
    if (nextToken === undefined) break;
    if (entries.length >= run.maxItems) {
      stop = "rows";
      break;
    }
    if (requests >= S3_MAX_PAGES_PER_RUN) {
      stop = "page-cap";
      break;
    }
    if (run.summarize === true && timeIsUp()) {
      stop = "time";
      break;
    }
  }
  const outcome = {
    kind: "objects" as const,
    entries,
    stop,
    ...(nextToken === undefined ? {} : { nextToken }),
    requests,
    undecodable,
  };
  if (run.summarize !== true) return outcome;
  const summary = { objects: 0, bytes: 0, stop: "complete" as S3SummaryStop };
  const add = (objects: readonly ListedObject[]): void => {
    summary.objects += objects.length;
    for (const { size } of objects) summary.bytes += size;
  };
  add(entries.flatMap((entry) => (entry.kind === "object" ? [entry.object] : [])));
  for (let more = nextToken !== undefined; more; requests++) {
    if (requests >= S3_MAX_PAGES_PER_RUN) summary.stop = "page-cap";
    else if (timeIsUp()) summary.stop = "time";
    if (summary.stop !== "complete") break;
    // oxlint-disable-next-line no-await-in-loop -- each page starts after the continuation token of the page before it.
    const answer = await read(run.pageSize);
    add(answer.page.keys);
    undecodable += answer.page.undecodable;
    more = answer.nextToken !== undefined;
  }
  return { ...outcome, requests, undecodable, summary };
}

/**
 * A `find` run: the listing with no delimiter, whole pages of it, each object held to every filter the command gives.
 * It stops at the matches wanted, at the server's last page, after the page cap or at four fifths of its time. A stop
 * inside a page resumes at that page's own token with the objects already read skipped, the AWS CLI's truncate amount:
 * over a listing that has not changed no match is lost and none is shown twice. The amount is a count, so a page that
 * comes back shorter leaves the rest of it to the next page, and a key deleted meanwhile moves it by one.
 */
async function findObjects(
  surface: S3Surface,
  command: Extract<S3ConsoleCommand, { kind: "find" }>,
  context: S3RunContext,
): Promise<S3Outcome> {
  const { name, largerThan, newerThan, resume } = command;
  const since =
    newerThan === undefined ? undefined : "at" in newerThan ? newerThan.at : context.now() - newerThan.ageMs;
  const matches = name === undefined ? undefined : nameMatcher(name);
  const timeIsUp = timeKeeper(context);
  const read = pageReader(surface, { ...command, delimiter: false }, resume?.continuationToken, context);
  const found: ListedObject[] = [];
  let keysRead = 0;
  let undated = 0;
  let undecodable = 0;
  let skip = resume?.truncateAmount ?? 0;
  let pageToken = resume?.continuationToken;
  const outcome = (requests: number, stop: S3RunStop, next?: S3ResumeToken): S3Outcome => ({
    kind: "found",
    objects: found,
    stop,
    ...(next === undefined ? {} : { next }),
    requests,
    keysRead,
    undated,
    undecodable,
  });
  for (let requests = 1; ; requests++) {
    // oxlint-disable-next-line no-await-in-loop -- each page starts after the continuation token of the page before it.
    const { page, nextToken } = await read(S3_KEY_SCAN_MAX_COUNT);
    undecodable += page.undecodable;
    for (let at = skip; at < page.keys.length; at++) {
      const object = page.keys[at];
      keysRead += 1;
      if (matches !== undefined && !matches(object.key)) continue;
      if (largerThan !== undefined && object.size <= largerThan) continue;
      if (since !== undefined) {
        const modified = object.lastModified === undefined ? Number.NaN : Date.parse(object.lastModified);
        if (Number.isNaN(modified)) {
          undated += 1;
          continue;
        }
        if (modified <= since) continue;
      }
      found.push(object);
      if (found.length < command.maxItems) continue;
      const read = at + 1;
      if (read < page.keys.length)
        return outcome(requests, "rows", {
          ...(pageToken === undefined ? {} : { continuationToken: pageToken }),
          truncateAmount: read,
        });
      return nextToken === undefined
        ? outcome(requests, "complete")
        : outcome(requests, "rows", { continuationToken: nextToken });
    }
    skip = Math.max(0, skip - page.keys.length);
    if (nextToken === undefined) return outcome(requests, "complete");
    const goOn = { continuationToken: nextToken, ...(skip === 0 ? {} : { truncateAmount: skip }) };
    if (requests >= S3_MAX_PAGES_PER_RUN) return outcome(requests, "page-cap", goOn);
    if (timeIsUp()) return outcome(requests, "time", goOn);
    pageToken = nextToken;
  }
}

/** One page of versions, no marker; an over-full page is cut client-side, folder rows first. */
async function listVersions(
  surface: S3Surface,
  command: Extract<S3ConsoleCommand, { kind: "list-object-versions" }>,
  context: S3RunContext,
): Promise<S3Outcome> {
  const request = {
    bucket: command.bucket,
    prefix: command.prefix,
    ...(command.delimiter ? { delimiter: "/" as const } : {}),
    maxKeys: command.maxItems,
  };
  const listing = await send(surface, "ListObjectVersions", context.call, () =>
    surface.client.listObjectVersions(request, context.call),
  );
  if (listing.prefixes.length + listing.entries.length <= command.maxItems)
    return { kind: "versions", listing, cut: false };
  const prefixes = listing.prefixes.slice(0, command.maxItems);
  const entries = listing.entries.slice(0, command.maxItems - prefixes.length);
  return { kind: "versions", listing: { ...listing, prefixes, entries }, cut: true };
}

/** One page of unfinished uploads; MinIO and Silo send every one whatever the bound, so the page is cut here. */
async function listUploads(
  surface: S3Surface,
  { bucket, prefix, maxItems }: Extract<S3ConsoleCommand, { kind: "list-multipart-uploads" }>,
  context: S3RunContext,
): Promise<S3Outcome> {
  const { uploads, isTruncated } = await send(surface, "ListMultipartUploads", context.call, () =>
    surface.client.listMultipartUploads({ bucket, prefix, maxUploads: maxItems }, context.call),
  );
  return {
    kind: "uploads",
    uploads: uploads.slice(0, maxItems),
    more: isTruncated || uploads.length > maxItems,
    narrowed: prefix !== "",
  };
}

async function listParts(
  surface: S3Surface,
  { bucket, key, uploadId, maxItems }: Extract<S3ConsoleCommand, { kind: "list-parts" }>,
  context: S3RunContext,
): Promise<S3Outcome> {
  const { parts, isTruncated } = await send(surface, "ListParts", context.call, () =>
    surface.client.listParts({ bucket, key, uploadId, maxParts: maxItems }, context.call),
  );
  return { kind: "parts", parts: parts.slice(0, maxItems), more: isTruncated || parts.length > maxItems };
}

/**
 * The HEAD of an object, or of the version a command names. A server that keeps no versions ignores the id and answers
 * for the object as it is now (Garage 2.4.1), which only its answer naming no version tells; "null" is that object.
 * An answer that names another version than the one asked for is refused too.
 */
async function headOf(
  surface: S3Surface,
  { bucket, key, versionId }: { readonly bucket: string; readonly key: string; readonly versionId?: string },
  context: S3RunContext,
): Promise<ObjectHead> {
  const head = await send(surface, "HeadObject", context.call, () =>
    surface.client.headObject(bucket, key, context.call, versionId),
  );
  const answered = head.versionId ?? "null";
  if (versionId === undefined || versionId === answered) return head;
  const [asked, k, b] = [shownName(versionId), shownName(key), shownName(bucket)];
  throw new QueryError(
    head.versioned
      ? S3_ERROR_SENTENCES.versionOther(shownName(answered), asked, k, b)
      : S3_ERROR_SENTENCES.versionIgnored(asked, k, b),
  );
}

async function preview(
  surface: S3Surface,
  command: Extract<S3ConsoleCommand, { kind: "preview" }>,
  context: S3RunContext,
  deps: S3ExecuteDeps,
): Promise<S3Outcome> {
  const { bucket, key, versionId } = command;
  const head = await headOf(surface, command, context);
  const previewHead = deps.toPreviewHead(head, bucket, key);
  if (typeof previewHead === "string") throw new QueryError(previewHead);
  try {
    const answer = await deps.previewObject({
      head: previewHead,
      reader: deps.rangeReader(surface.client, bucket, key, context.call, versionId),
      request: command.request,
      purpose: "console",
      signal: context.call.signal,
    });
    return { kind: "preview", preview: answer };
  } catch (error) {
    throw surface.fail(error, "GetObject");
  }
}

/**
 * A link to one object. A connection that makes none is refused before anything is sent. The HEAD comes first: the link
 * reads with this connection's own key, so an object the key cannot read, or one that is not there, would make a link
 * that does not open. An archived object answers a HEAD and no read, so the grid says that its link has to wait for a
 * restore. The link itself is signed here and sends nothing.
 */
async function sharingLink(
  surface: S3Surface,
  command: Extract<S3ConsoleCommand, { kind: "presign" }>,
  context: S3RunContext,
): Promise<S3Outcome> {
  const { options } = surface;
  const keys = linkKeys(options);
  if (typeof keys === "string") throw new RefusedBeforeSendError(keys);
  const head = await headOf(surface, command, context);
  const request = {
    endpoint: s3EndpointText(options),
    path: objectPath(command.bucket, command.key),
    expiresInSeconds: command.expiresIn,
    signedAt: new Date(context.now()),
  };
  return { kind: "link", link: presignedGet(request, keys, options.region), archived: awaitsRestore(head) };
}

/** The typed answers of one accepted command. */
export async function executeS3Command(
  surface: S3Surface,
  parsed: ParsedS3Command,
  context: S3RunContext,
  deps: S3ExecuteDeps = DEFAULT_DEPS,
): Promise<S3Outcome> {
  const command = parsed.command;
  const { client } = surface;
  const { call } = context;
  switch (command.kind) {
    case "ls":
      return command.bucket === ""
        ? listBuckets(surface, command.bucketNamePrefix, command.maxItems, context)
        : listObjects(
            surface,
            {
              bucket: command.bucket,
              prefix: command.prefix,
              delimiter: !command.recursive,
              maxItems: command.maxItems,
              pageSize: command.pageSize,
              summarize: command.summarize,
            },
            context,
          );
    case "presign":
      return sharingLink(surface, command, context);
    case "list-buckets":
      return listBuckets(surface, command.prefix, command.maxItems, context);
    case "list-objects-v2":
      return listObjects(surface, command, context);
    case "list-object-versions":
      return listVersions(surface, command, context);
    case "head-bucket":
      return {
        kind: "bucket-head",
        head: await send(surface, "HeadBucket", call, () => client.headBucket(command.bucket, call)),
      };
    case "head-object":
      return { kind: "object-head", head: await headOf(surface, command, context) };
    case "get-object-tagging":
      return {
        kind: "tags",
        tags: await send(surface, "GetObjectTagging", call, () =>
          client.getObjectTagging(command.bucket, command.key, call, command.versionId),
        ),
      };
    case "get-bucket-location":
      return {
        kind: "location",
        region: await send(surface, "GetBucketLocation", call, () => client.getBucketLocation(command.bucket, call)),
      };
    case "get-bucket-versioning":
      return {
        kind: "versioning",
        state: await send(surface, "GetBucketVersioning", call, () => client.getBucketVersioning(command.bucket, call)),
      };
    case "get-bucket-policy":
      return {
        kind: "policy",
        policy: await send(surface, "GetBucketPolicy", call, () => client.getBucketPolicy(command.bucket, call)),
      };
    case "get-bucket-tagging":
      return {
        kind: "tags",
        tags: await send(surface, "GetBucketTagging", call, () => client.getBucketTagging(command.bucket, call)),
      };
    case "get-bucket-lifecycle-configuration":
    case "get-bucket-cors":
    case "get-bucket-encryption":
    case "get-object-lock-configuration":
    case "get-public-access-block":
    case "get-bucket-notification-configuration": {
      const operation = S3_BUCKET_SETTING_OPERATIONS[command.kind];
      const setting = await send(surface, operation, call, () =>
        client.getBucketSetting(operation, command.bucket, call),
      );
      return { kind: "setting", operation, setting };
    }
    case "list-multipart-uploads":
      return listUploads(surface, command, context);
    case "list-parts":
      return listParts(surface, command, context);
    case "preview":
      return preview(surface, command, context, deps);
    case "find":
      return findObjects(surface, command, context);
  }
}
