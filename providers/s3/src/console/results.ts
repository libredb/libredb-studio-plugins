/**
 * Each S3 console command's grid and notices: the outcome `execute.ts` returns, as a
 * `QueryResult`. Every value comes from a field the client's typed answers carry.
 *
 * Pure: `execute.ts` and the record call it. Notices are `warnings`, absent when there is none
 * (`../query-result.ts`), those about the answer first and then the matched-options and no-op options notices,
 * which are about the command, as Oxia orders them. No notice names a tag set's version: the client's
 * GetObjectTagging returns no version id.
 *
 * Every text cell the server wrote goes through the cell bound, and a grid holds at most `S3_RESULT_MAX_ROWS` rows:
 * the run cuts the listings, and this module cuts the tags, whose count only the response size bounds, before any
 * row past the bound is built.
 */
import type { BucketSetting, S3SettingOperation, SettingValue } from "../bucket-settings";
import type { BucketHead } from "../client";
import type { ObjectHead } from "../headers";
import { replacedKeysSentence } from "../names";
import { isLoopbackHost } from "../plaintext";
import type { S3Link } from "../presign";
import type { S3Preview } from "../preview";
import { counted, previewQueryResult } from "../preview-render";
import type { QueryResult, QueryWarning } from "../query-result";
import type { ListedObject, ObjectTag, UploadEntry, UploadPart, VersionListing, VersioningState } from "../shapes";
import { joinWithAnd, type ParsedS3Command, type S3ConsoleCommand } from "./commands";
import { S3_CELL_CHARS, S3_RESULT_MAX_ROWS } from "./constants";
import { cliEtag, humanReadableSize, isoUtc, lsDate } from "./format";
import { s3ReadOnCommand } from "./generators";
import { objectName } from "./name-pattern";
import { encodeS3StartingToken, type S3ResumeToken } from "./token";
import type { S3WriteOutcome } from "./writes";

/** Why a ListObjectsV2 run stopped: the server's last page, the rows wanted, the page cap, or the run's time. */
export type S3RunStop = "complete" | "rows" | "page-cap" | "time";
export type S3SummaryStop = Exclude<S3RunStop, "rows">;

/** One row of an object listing: a folder (CommonPrefixes) or an object (Contents). */
export type S3ListedEntry =
  { readonly kind: "prefix"; readonly prefix: string } | { readonly kind: "object"; readonly object: ListedObject };

/** What a run returns: the client's typed answers, plus the run's page count and stop reason for a listing. */
export type S3Outcome =
  | {
      readonly kind: "buckets";
      readonly buckets: readonly { readonly name: string; readonly created?: string }[];
      /** More names matched than --max-items keeps. */
      readonly cut: boolean;
      /** The server sent a continuation token the client did not follow. */
      readonly truncated: boolean;
      readonly invalidNames: number;
      /** Set on a pinned connection, which sends no ListBuckets. */
      readonly pinned?: string;
    }
  | {
      readonly kind: "objects";
      readonly entries: readonly S3ListedEntry[];
      readonly stop: S3RunStop;
      /** The service's next token, present when the run stopped with more to read. */
      readonly nextToken?: string;
      readonly requests: number;
      readonly undecodable: number;
      /** `ls --summarize`: every object the run read, past the rows it keeps too, and why it read no more. */
      readonly summary?: { readonly objects: number; readonly bytes: number; readonly stop: S3SummaryStop };
    }
  | {
      readonly kind: "found";
      readonly objects: readonly ListedObject[];
      readonly stop: S3RunStop;
      /** Where to go on, present when the run stopped with more to read. */
      readonly next?: S3ResumeToken;
      readonly requests: number;
      readonly keysRead: number;
      /** Objects that passed every other filter and carry no date that --newer-than can read. */
      readonly undated: number;
      readonly undecodable: number;
    }
  | { readonly kind: "versions"; readonly listing: VersionListing; readonly cut: boolean }
  | {
      readonly kind: "uploads";
      readonly uploads: readonly UploadEntry[];
      readonly more: boolean;
      /** Whether a prefix was asked for. */
      readonly narrowed: boolean;
    }
  | { readonly kind: "parts"; readonly parts: readonly UploadPart[]; readonly more: boolean }
  | { readonly kind: "bucket-head"; readonly head: BucketHead }
  | { readonly kind: "object-head"; readonly head: ObjectHead }
  | { readonly kind: "tags"; readonly tags: readonly ObjectTag[] }
  | { readonly kind: "location"; readonly region: string }
  | { readonly kind: "versioning"; readonly state: VersioningState }
  | { readonly kind: "policy"; readonly policy: string | null }
  | { readonly kind: "setting"; readonly operation: S3SettingOperation; readonly setting: BucketSetting | null }
  | { readonly kind: "preview"; readonly preview: S3Preview }
  | { readonly kind: "link"; readonly link: S3Link; readonly archived: boolean }
  | S3WriteOutcome;

/** The notices whose text is fixed. */
export const S3_CONSOLE_NOTICES = Object.freeze({
  bucketsNotAllListed:
    "The server holds more buckets than it listed in one answer, and Studio does not ask for the rest in this version: put a bucket's name in the Bucket field of the connection to read it.",
  noMatch: "No key and no folder begins with this prefix.",
  bucketNoRegion: "The bucket exists and this connection may read it: the server sent no region for it.",
  versioningNever: "Versioning was never turned on for this bucket: S3 answers no Status.",
  noTags: "The object has no tags.",
  noBucketTags: "The bucket has no tags.",
  noPolicy: "The bucket has no policy.",
  noLifecycle: "The bucket has no lifecycle rules.",
  noCors: "The bucket has no CORS rules.",
  noEncryption: "The bucket has no default encryption configured.",
  noObjectLock: "The bucket has no object lock configured.",
  noPublicAccessBlock: "The bucket has no public access block configured.",
  noNotifications: "The bucket has no event notifications configured.",
  moreVersions: "The server holds more versions than this page shows: narrow --prefix to see the rest.",
  moreUploads:
    "The server holds more unfinished uploads than this page shows: narrow --prefix to see others, which on MinIO and Silo takes a whole key.",
  // Measured on MinIO and Silo: after a restart the listing leaves an older upload out, while list-parts still reads it
  // by its id. No answer names the server, so every listing of a whole bucket says it.
  uploadsSinceStart:
    "MinIO and Silo list only those started since the server last started: --prefix with its whole key finds an older one.",
  noUploads: "The server lists no unfinished uploads in this bucket. {sinceStart}",
  noUploadsHere:
    "The server lists no unfinished upload for this prefix. MinIO and Silo match only a whole key: without --prefix they list those started since the server last started.",
  moreParts: `The upload has more parts than this page shows: Studio shows at most ${S3_RESULT_MAX_ROWS} of them and does not read on in this version.`,
  noParts: "The upload has no parts yet.",
  headersCut: "The server sent more headers than Studio reads, so some fields may be missing.",
  tagsCut: "The {what} has {total} tags, and the result holds the first {shown}, the most a Studio result holds.",
});

const count = (n: number): string => n.toLocaleString("en-US");

type Row = Record<string, unknown>;
type Notice = string | undefined;

interface CellBound {
  readonly text: (value: string) => string;
  /** An optional value, written by `write` when present (a date or an ETag), then bounded; null when absent. */
  readonly optional: (value: string | undefined | null, write?: (text: string) => string) => string | null;
  readonly notice: () => Notice;
}

/** Cells over the bound are cut on a character, never between a surrogate pair, and counted for one notice. */
function cellBound(): CellBound {
  let cut = 0;
  const text = (value: string): string => {
    if (value.length <= S3_CELL_CHARS) return value;
    cut += 1;
    const last = value.charCodeAt(S3_CELL_CHARS - 1);
    return value.slice(0, last >= 0xd800 && last <= 0xdbff ? S3_CELL_CHARS - 1 : S3_CELL_CHARS);
  };
  return {
    text,
    optional: (value, write = (same) => same) => (value === undefined || value === null ? null : text(write(value))),
    notice: () => (cut === 0 ? undefined : `${count(cut)} cell(s) were cut at ${count(S3_CELL_CHARS)} characters.`),
  };
}

/** The names the client counted and did not list. */
const undecodableNotice = (n: number): Notice =>
  n > 0
    ? `${count(n)} names on the pages read are not UTF-8 text or not a valid name, so Studio does not list them.`
    : undefined;

/** The matched-options notice: the connection-owned options that named the connection's own value. */
function matchedNotice(matched: ParsedS3Command["matched"]): Notice {
  if (matched.length === 0) return undefined;
  const one = matched.length === 1;
  const what = matched.map((option) => (option === "--endpoint-url" ? "endpoint" : "region"));
  return `${joinWithAnd(matched)} ${one ? "names" : "name"} this connection's own ${joinWithAnd(what)}, so ${one ? "it changes" : "they change"} nothing: the connection decides where Studio connects and which region signs.`;
}

/** The no-op options notice: the options that change only how the AWS CLI prints. */
function noOpNotice(noOps: readonly string[]): Notice {
  if (noOps.length === 0) return undefined;
  return `${joinWithAnd(noOps)} ${noOps.length === 1 ? "changes" : "change"} nothing in Studio: every result is a grid.`;
}

function grid(
  fields: string[],
  rows: Row[],
  notices: readonly Notice[],
  parsed: ParsedS3Command,
  executionTime: number,
  columnTypes?: Record<string, string>,
): QueryResult {
  const warnings: QueryWarning[] = [...notices, matchedNotice(parsed.matched), noOpNotice(parsed.noOps)]
    .filter((notice): notice is string => notice !== undefined)
    .map((message) => ({ message }));
  return {
    rows,
    fields,
    rowCount: rows.length,
    executionTime,
    ...(columnTypes === undefined ? {} : { columnTypes }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

type LsCommand = Extract<S3ConsoleCommand, { kind: "ls" }>;
type ObjectsOutcome = Extract<S3Outcome, { kind: "objects" }>;

/** The read-on notice: the first rows, why the run stopped, and how to read on. */
function readOnNotice(command: S3ConsoleCommand, outcome: ObjectsOutcome): Notice {
  if (outcome.stop === "complete" || outcome.nextToken === undefined) return undefined;
  const rows = count(outcome.entries.length);
  const reason =
    outcome.stop === "page-cap"
      ? `, after ${count(outcome.requests)} requests, the most one run sends`
      : outcome.stop === "time"
        ? ", all this run had time for"
        : command.kind === "list-objects-v2" && command.maxItemsGiven
          ? ""
          : ", the most a Studio result holds";
  const token = encodeS3StartingToken({ continuationToken: outcome.nextToken });
  if (command.kind === "ls")
    return `The result holds the first ${rows} rows${reason}: to read on, run ${s3ReadOnCommand({
      bucket: command.bucket,
      prefix: command.prefix,
      delimiter: !command.recursive,
      startingToken: token,
    })}.`;
  return `The result holds the first ${rows} rows${reason}: to read on, run the command again with --starting-token ${token}.`;
}

/** The CLI's `ls` name of a folder: the segment before its last slash, and a slash; found without splitting it. */
function folderName(prefix: string): string {
  const end = prefix.lastIndexOf("/");
  return end < 0 ? `${prefix}/` : `${prefix.slice(prefix.lastIndexOf("/", end - 1) + 1, end)}/`;
}

const lastSegment = (key: string): string => key.slice(key.lastIndexOf("/") + 1);

function lsObjects(
  command: LsCommand,
  outcome: ObjectsOutcome,
  parsed: ParsedS3Command,
  executionTime: number,
): QueryResult {
  const cells = cellBound();
  const rows = outcome.entries.map((entry): Row =>
    entry.kind === "prefix"
      ? {
          kind: "prefix",
          last_modified: null,
          size: null,
          name: cells.text(folderName(entry.prefix)),
          key: cells.text(entry.prefix),
        }
      : {
          kind: "object",
          last_modified: cells.optional(entry.object.lastModified, lsDate),
          size: command.humanReadable ? humanReadableSize(entry.object.size) : entry.object.size,
          name: cells.text(command.recursive ? entry.object.key : lastSegment(entry.object.key)),
          key: cells.text(entry.object.key),
        },
  );
  let summary: Notice;
  if (outcome.summary !== undefined) {
    const { objects, bytes, stop } = outcome.summary;
    const size = command.humanReadable ? humanReadableSize(bytes) : String(bytes);
    const why = stop === "time" ? "all this run had time for" : "the most one run sends";
    const early =
      stop === "complete"
        ? ""
        : ` These totals are not complete: the listing goes on after ${counted(outcome.requests, "request", "requests")}, ${why}.`;
    const unlisted = outcome.undecodable === 0 ? "" : " The names Studio does not list are not counted.";
    summary = `Total Objects: ${objects}. Total Size: ${size}.${unlisted}${early}`;
  }
  return grid(
    ["kind", "last_modified", "size", "name", "key"],
    rows,
    [
      readOnNotice(command, outcome),
      summary,
      outcome.entries.length === 0 && outcome.stop === "complete" ? S3_CONSOLE_NOTICES.noMatch : undefined,
      undecodableNotice(outcome.undecodable),
      cells.notice(),
    ],
    parsed,
    executionTime,
    { last_modified: "timestamp" },
  );
}

function apiObjects(
  command: S3ConsoleCommand,
  outcome: ObjectsOutcome,
  parsed: ParsedS3Command,
  executionTime: number,
): QueryResult {
  const cells = cellBound();
  const rows = outcome.entries.map((entry): Row =>
    entry.kind === "prefix"
      ? {
          Kind: "CommonPrefix",
          Key: cells.text(entry.prefix),
          Size: null,
          LastModified: null,
          ETag: null,
          StorageClass: null,
        }
      : {
          Kind: "Object",
          Key: cells.text(entry.object.key),
          Size: entry.object.size,
          LastModified: cells.optional(entry.object.lastModified, isoUtc),
          ETag: cells.optional(entry.object.etag, cliEtag),
          StorageClass: cells.optional(entry.object.storageClass),
        },
  );
  return grid(
    ["Kind", "Key", "Size", "LastModified", "ETag", "StorageClass"],
    rows,
    [readOnNotice(command, outcome), undecodableNotice(outcome.undecodable), cells.notice()],
    parsed,
    executionTime,
    { LastModified: "timestamp" },
  );
}

type FoundOutcome = Extract<S3Outcome, { kind: "found" }>;

/** How much of the listing a `find` read, how many keys matched, and how to go on where it stopped early. */
function foundNotice(command: Extract<S3ConsoleCommand, { kind: "find" }>, outcome: FoundOutcome): string {
  const read = `This run read ${count(outcome.keysRead)} ${outcome.keysRead === 1 ? "key" : "keys"}`;
  const matching = `${count(outcome.objects.length)} ${outcome.objects.length === 1 ? "matches" : "match"}`;
  if (outcome.next === undefined)
    return `${read}, ${command.resume === undefined ? "every key of the listing" : "up to the end of the listing"}: ${matching}.`;
  const again = `run the command again with --starting-token ${encodeS3StartingToken(outcome.next)}.`;
  if (outcome.stop !== "rows")
    return `${read}, ${outcome.stop === "time" ? "all it had time for" : `in ${count(outcome.requests)} requests, the most one run sends`}, and ${matching} so far: the listing goes on, so the search is not complete. To go on, ${again}`;
  const most = command.maxItemsGiven ? "" : ", the most a Studio result holds";
  return `${read} and the result holds the first ${counted(outcome.objects.length, "match", "matches")}${most}: to go on, ${again}`;
}

function foundGrid(outcome: FoundOutcome, parsed: ParsedS3Command, executionTime: number): QueryResult {
  const cells = cellBound();
  const rows = outcome.objects.map((object): Row => ({
    name: cells.text(objectName(object.key)),
    key: cells.text(object.key),
    size: object.size,
    last_modified: cells.optional(object.lastModified, lsDate),
    storage_class: cells.optional(object.storageClass),
  }));
  const { undated } = outcome;
  return grid(
    ["name", "key", "size", "last_modified", "storage_class"],
    rows,
    [
      foundNotice(parsed.command as Extract<S3ConsoleCommand, { kind: "find" }>, outcome),
      undated === 0
        ? undefined
        : undated === 1
          ? "1 object that passes the other filters has no date Studio can read, so --newer-than leaves it out."
          : `${count(undated)} objects that pass the other filters have no date Studio can read, so --newer-than leaves them out.`,
      undecodableNotice(outcome.undecodable),
      cells.notice(),
    ],
    parsed,
    executionTime,
    { last_modified: "timestamp" },
  );
}

/** The `Field`/`Value` rows of a HEAD of an object: each field the client's answer carries, in a fixed order. */
function objectHeadRows(head: ObjectHead): [string, unknown][] {
  const rows: [string, unknown][] = [];
  const add = (field: string, value: unknown): void => {
    if (value !== null) rows.push([field, value]);
  };
  add("ContentLength", head.size);
  add("ETag", head.etag === null ? null : cliEtag(head.etag));
  add("LastModified", head.lastModified === null ? null : isoUtc(head.lastModified));
  add("ContentType", head.contentType);
  add("ContentEncoding", head.contentEncoding);
  add("StorageClass", head.storageClass);
  add("VersionId", head.versionId);
  add("DeleteMarker", head.deleteMarker ? true : null);
  add("TagCount", head.taggingCount);
  add("ServerSideEncryption", head.serverSideEncryption);
  add("Restore", head.restore);
  add("ArchiveStatus", head.archiveStatus);
  add("MissingMeta", head.missingMetadata);
  // Code-unit order on purpose: a fixed byte order, where a locale comparison would reorder names by case and
  // punctuation.
  for (const name of Object.keys(head.userMetadata).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const value of head.userMetadata[name]) rows.push([`Metadata.${name}`, value]);
  }
  return rows;
}

function fieldValue(
  pairs: readonly [string, unknown][],
  notices: readonly Notice[],
  parsed: ParsedS3Command,
  executionTime: number,
): QueryResult {
  const cells = cellBound();
  const rows = pairs.map(([field, value]): Row => ({
    Field: cells.text(field),
    Value: typeof value === "string" ? cells.text(value) : value,
  }));
  return grid(["Field", "Value"], rows, [...notices, cells.notice()], parsed, executionTime);
}

/** The link, never cut by the cell bound, until when it works, and what the address it names means for who opens it. */
function linkGrid(
  { link: { url, origin, expiresAt }, archived }: Extract<S3Outcome, { kind: "link" }>,
  parsed: ParsedS3Command,
  executionTime: number,
): QueryResult {
  const reach = isLoopbackHost(new URL(origin).hostname)
    ? "which is whatever machine it is opened on, so it works only on the one that runs Studio's server."
    : "so it works only where that address reaches this server.";
  return grid(
    ["Url", "ExpiresAt"],
    [{ Url: url, ExpiresAt: expiresAt }],
    [
      `Until ${expiresAt}, whoever holds this link reads the object without a key, and Studio cannot take it back.`,
      `The link names ${origin}, ${reach}`,
      archived
        ? "The server keeps this object in an archive, so the link opens only once the object is restored."
        : undefined,
    ],
    parsed,
    executionTime,
    { ExpiresAt: "timestamp" },
  );
}

/** What a write changed, its notices first: what was done, and what of it can be undone. */
function writtenGrid(outcome: S3WriteOutcome, parsed: ParsedS3Command, executionTime: number): QueryResult {
  const bound = cellBound();
  const rows = outcome.rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([field, value]) => [field, typeof value === "string" ? bound.text(value) : value]),
    ),
  );
  return grid(
    [...outcome.fields],
    rows,
    [...outcome.notices, bound.notice()],
    parsed,
    executionTime,
    outcome.fields.includes("LastModified") ? { LastModified: "timestamp" } : undefined,
  );
}

type BucketsOutcome = Extract<S3Outcome, { kind: "buckets" }>;

/** A bucket listing: the `ls` names and dates, or the `s3api` ones. */
function bucketsGrid(
  command: S3ConsoleCommand,
  outcome: BucketsOutcome,
  parsed: ParsedS3Command,
  executionTime: number,
): QueryResult {
  const cells = cellBound();
  const asLs = command.kind === "ls";
  const [nameField, dateField] = asLs ? ["name", "creation_date"] : ["Name", "CreationDate"];
  const rows = outcome.buckets.map((bucket): Row =>
    asLs
      ? { creation_date: cells.optional(bucket.created, lsDate), name: cells.text(bucket.name) }
      : { Name: cells.text(bucket.name), CreationDate: cells.optional(bucket.created, isoUtc) },
  );
  return grid(
    asLs ? [dateField, nameField] : [nameField, dateField],
    rows,
    [
      outcome.pinned === undefined
        ? undefined
        : `This connection is pinned to bucket ${outcome.pinned}, so Studio lists that bucket alone and sends no ListBuckets.`,
      outcome.cut
        ? `The server lists more buckets than this result holds, so Studio shows the first ${count(rows.length)} by name: narrow the list with --prefix.`
        : undefined,
      outcome.truncated ? S3_CONSOLE_NOTICES.bucketsNotAllListed : undefined,
      undecodableNotice(outcome.invalidNames),
      cells.notice(),
    ],
    parsed,
    executionTime,
    { [dateField]: "timestamp" },
  );
}

/** A setting's cell: a list or an object as JSON text, anything else as it is. */
const settingCell = (value: SettingValue): string | number | boolean =>
  typeof value === "object" ? JSON.stringify(value) : value;

/** Each setting's grid: the list one row stands for, with the columns that lead it, and the word for a bucket without. */
const SETTING_GRIDS: Readonly<
  Record<S3SettingOperation, { readonly none: string; readonly list?: string; readonly first?: readonly string[] }>
> = Object.freeze({
  GetBucketLifecycleConfiguration: {
    none: S3_CONSOLE_NOTICES.noLifecycle,
    list: "Rules",
    first: ["ID", "Status", "Filter"],
  },
  GetBucketCors: {
    none: S3_CONSOLE_NOTICES.noCors,
    list: "CORSRules",
    first: ["ID", "AllowedOrigins", "AllowedMethods", "AllowedHeaders", "ExposeHeaders", "MaxAgeSeconds"],
  },
  GetBucketEncryption: {
    none: S3_CONSOLE_NOTICES.noEncryption,
    list: "Rules",
    first: ["ApplyServerSideEncryptionByDefault"],
  },
  GetObjectLockConfiguration: { none: S3_CONSOLE_NOTICES.noObjectLock },
  GetPublicAccessBlock: { none: S3_CONSOLE_NOTICES.noPublicAccessBlock },
  GetBucketNotificationConfiguration: { none: S3_CONSOLE_NOTICES.noNotifications },
});

/**
 * A rule list as one row a rule: the setting's own columns that any rule has, then every other member the rules hold,
 * first seen first. A member of the document beside the list is named in a notice, since no row can hold it.
 */
function ruleRows(
  document: BucketSetting,
  list: string,
  first: readonly string[],
  parsed: ParsedS3Command,
  executionTime: number,
): QueryResult {
  const rules = document[list] as readonly BucketSetting[];
  const shown = rules.slice(0, S3_RESULT_MAX_ROWS);
  const held = new Set(shown.flatMap((rule) => Object.keys(rule)));
  const fields = [...first.filter((name) => held.has(name)), ...[...held].filter((name) => !first.includes(name))];
  const cells = cellBound();
  const rows = shown.map((rule): Row => {
    const row: [string, unknown][] = fields.map((name) => {
      const cell = Object.hasOwn(rule, name) ? settingCell(rule[name]) : null;
      return [name, typeof cell === "string" ? cells.text(cell) : cell];
    });
    return Object.fromEntries(row);
  });
  const beside = Object.keys(document).filter((name) => name !== list);
  return grid(
    fields,
    rows,
    [
      rules.length > shown.length
        ? `The bucket has ${count(rules.length)} rules, and the result holds the first ${count(shown.length)}, the most a Studio result holds.`
        : undefined,
      beside.length > 0
        ? `The answer also holds ${joinWithAnd(beside)} beside its rules: the bucket's Source shows the whole answer.`
        : undefined,
      cells.notice(),
    ],
    parsed,
    executionTime,
  );
}

function settingGrid(
  operation: S3SettingOperation,
  document: BucketSetting | null,
  parsed: ParsedS3Command,
  executionTime: number,
): QueryResult {
  const { none, list, first = [] } = SETTING_GRIDS[operation];
  if (document === null) return fieldValue([], [none], parsed, executionTime);
  if (list !== undefined && Array.isArray(document[list]))
    return ruleRows(document, list, first, parsed, executionTime);
  const pairs = Object.entries(document).map(([name, value]): [string, unknown] => [name, settingCell(value)]);
  return fieldValue(pairs, [], parsed, executionTime);
}

/** A preview: the preview engine's console result, with the notices about the command after its own. */
function previewGrid(preview: S3Preview, parsed: ParsedS3Command, executionTime: number): QueryResult {
  const base = previewQueryResult(preview, executionTime);
  const own = [matchedNotice(parsed.matched), noOpNotice(parsed.noOps)]
    .filter((notice): notice is string => notice !== undefined)
    .map((message) => ({ message }));
  const warnings = [...(base.warnings ?? []), ...own];
  return { ...base, ...(warnings.length === 0 ? {} : { warnings }) };
}

/** The outcome of one run as its grid. */
export function s3Result(outcome: S3Outcome, parsed: ParsedS3Command, executionTime: number): QueryResult {
  const command = parsed.command;
  switch (outcome.kind) {
    case "buckets":
      return bucketsGrid(command, outcome, parsed, executionTime);
    case "objects":
      return command.kind === "ls"
        ? lsObjects(command, outcome, parsed, executionTime)
        : apiObjects(command, outcome, parsed, executionTime);
    case "found":
      return foundGrid(outcome, parsed, executionTime);
    case "versions": {
      const cells = cellBound();
      const { listing } = outcome;
      const rows: Row[] = [
        ...listing.prefixes.map((name): Row => ({
          Kind: "CommonPrefix",
          Key: cells.text(name),
          VersionId: null,
          IsLatest: null,
          LastModified: null,
          Size: null,
          ETag: null,
        })),
        ...listing.entries.map((entry): Row => ({
          Kind: entry.deleteMarker ? "DeleteMarker" : "Version",
          Key: cells.text(entry.key),
          VersionId: cells.optional(entry.versionId),
          IsLatest: entry.isLatest,
          LastModified: cells.optional(entry.lastModified, isoUtc),
          Size: entry.size,
          ETag: cells.optional(entry.etag, cliEtag),
        })),
      ];
      return grid(
        ["Kind", "Key", "VersionId", "IsLatest", "LastModified", "Size", "ETag"],
        rows,
        [
          listing.isTruncated || outcome.cut ? S3_CONSOLE_NOTICES.moreVersions : undefined,
          undecodableNotice(listing.undecodable),
          cells.notice(),
        ],
        parsed,
        executionTime,
        { LastModified: "timestamp", IsLatest: "boolean" },
      );
    }
    case "uploads": {
      const cells = cellBound();
      const { noUploads, noUploadsHere, uploadsSinceStart } = S3_CONSOLE_NOTICES;
      const none = outcome.uploads.length === 0 && !outcome.more;
      const whole = none ? noUploads.replace("{sinceStart}", uploadsSinceStart) : uploadsSinceStart;
      return grid(
        ["Key", "UploadId", "Initiated", "StorageClass"],
        outcome.uploads.map((one): Row => ({
          Key: cells.text(one.key),
          UploadId: cells.text(one.uploadId),
          Initiated: cells.optional(one.initiated, isoUtc),
          StorageClass: cells.optional(one.storageClass),
        })),
        [
          outcome.more ? S3_CONSOLE_NOTICES.moreUploads : undefined,
          outcome.narrowed ? (none ? noUploadsHere : undefined) : whole,
          replacedKeysSentence(outcome.uploads.map(({ key }) => key)),
          cells.notice(),
        ],
        parsed,
        executionTime,
        { Initiated: "timestamp" },
      );
    }
    case "parts": {
      const cells = cellBound();
      return grid(
        ["PartNumber", "Size", "LastModified", "ETag"],
        outcome.parts.map((one): Row => ({
          PartNumber: one.partNumber,
          Size: one.size,
          LastModified: cells.optional(one.lastModified, isoUtc),
          ETag: cells.optional(one.etag, cliEtag),
        })),
        [
          outcome.more ? S3_CONSOLE_NOTICES.moreParts : undefined,
          outcome.parts.length === 0 && !outcome.more ? S3_CONSOLE_NOTICES.noParts : undefined,
          cells.notice(),
        ],
        parsed,
        executionTime,
        { LastModified: "timestamp" },
      );
    }
    case "bucket-head":
      return outcome.head.bucketRegion === null
        ? fieldValue([], [S3_CONSOLE_NOTICES.bucketNoRegion], parsed, executionTime)
        : fieldValue([["BucketRegion", outcome.head.bucketRegion]], [], parsed, executionTime);
    case "object-head":
      return fieldValue(
        objectHeadRows(outcome.head),
        [outcome.head.headersCut ? S3_CONSOLE_NOTICES.headersCut : undefined],
        parsed,
        executionTime,
      );
    case "location":
      return fieldValue([["LocationConstraint", outcome.region]], [], parsed, executionTime);
    case "versioning": {
      const pairs: [string, unknown][] = [];
      if (outcome.state.status !== null) pairs.push(["Status", outcome.state.status]);
      if (outcome.state.mfaDelete !== null) pairs.push(["MFADelete", outcome.state.mfaDelete]);
      return fieldValue(
        pairs,
        [outcome.state.status === null ? S3_CONSOLE_NOTICES.versioningNever : undefined],
        parsed,
        executionTime,
      );
    }
    case "policy":
      return outcome.policy === null
        ? fieldValue([], [S3_CONSOLE_NOTICES.noPolicy], parsed, executionTime)
        : fieldValue([["Policy", outcome.policy]], [], parsed, executionTime);
    case "setting":
      return settingGrid(outcome.operation, outcome.setting, parsed, executionTime);
    case "tags": {
      const cells = cellBound();
      const ofBucket = command.kind === "get-bucket-tagging";
      const { tags } = outcome;
      const rows = tags
        .slice(0, S3_RESULT_MAX_ROWS)
        .map((tag): Row => ({ Key: cells.text(tag.key), Value: cells.text(tag.value) }));
      return grid(
        ["Key", "Value"],
        rows,
        [
          rows.length > 0 ? undefined : ofBucket ? S3_CONSOLE_NOTICES.noBucketTags : S3_CONSOLE_NOTICES.noTags,
          tags.length > rows.length
            ? S3_CONSOLE_NOTICES.tagsCut
                .replace("{what}", ofBucket ? "bucket" : "object")
                .replace("{total}", count(tags.length))
                .replace("{shown}", count(rows.length))
            : undefined,
          cells.notice(),
        ],
        parsed,
        executionTime,
      );
    }
    case "preview":
      return previewGrid(outcome.preview, parsed, executionTime);
    case "link":
      return linkGrid(outcome, parsed, executionTime);
    case "written":
      return writtenGrid(outcome, parsed, executionTime);
  }
}
