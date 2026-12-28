/**
 * The S3 command table and its parser: one console text to an
 * `S3ConsoleCommand`, or the first refusal that applies, as a whole sentence.
 *
 * Pure. Read with an empty context, the parse answers what the text alone says; read with the connection's endpoint,
 * region, pinned bucket, Writes field and read-only mode, it holds the text to that connection before any request (Oxia's split,
 * `packages/provider-oxia/src/cli/guard.ts`), so what the editor accepts and what runs are one parse. Flags are
 * read as the AWS CLI reads a shell-split argv where that is safe and refused where it is not: a repeated or
 * abbreviated flag, a separate value that begins with -, `--`, and a value or path that names a local file.
 *
 * Every refusal names a place, a flag or the connection's own value and never quotes a value the user typed; a typed
 * word is echoed at most 40 characters and never past its first =. The address rules are the package's
 * (`../names.ts`), read as predicates and worded here, naming the flag or the path and never the name.
 *
 * The table holds reads and the closed set of writes `../write-policy.ts` names. A write row is asked there first,
 * before a flag or a path of it is read, so a connection that may not write is told so whatever follows the command;
 * the manifest's editor write path names that gate. Every other write is refused by name on every connection, with what
 * to run instead where Studio has one.
 */
import { exceedsUtf8Bytes, type ShellRefusalCode, type ShellWord, utf8ByteLength } from "@libredb/provider-sdk/console";
import type { S3BucketSettingOperation } from "../bucket-settings";
import type { S3ObjectName } from "../errors";
import { bucketAddressRefusal, dotSegmentsLeaveBucket, objectAddressRefusal } from "../names";
import type { S3PreviewFormat, S3PreviewRequest } from "../preview";
import { counted, previewMaxRowsSentence, previewSentence } from "../preview-render";
import type { ObjectTag } from "../shapes";
import { isS3Write, refuseWrite, S3_WRITE_KINDS, type S3WriteKind, type S3WriteStance } from "../write-policy";
import {
  S3_ECHO_WORD_CHARS,
  S3_KEY_MAX_BYTES,
  S3_KEY_SCAN_MAX_COUNT,
  S3_LINK_DEFAULT_SECONDS,
  S3_LINK_MAX_SECONDS,
  S3_MAX_BUCKET_BYTES,
  S3_MAX_TEXT_BYTES,
  S3_PREVIEW_DEFAULT_ROWS,
  S3_PREVIEW_LIMITS,
  S3_RESULT_MAX_ROWS,
  S3_UPLOAD_ID_MAX_BYTES,
  S3_VERSION_ID_MAX_BYTES,
} from "./constants";
import { isOptionWord, s3CommandShape, s3Words } from "./lexer";
import { readS3Path } from "./paths";
import { readTagSet, TAG_SET_SHAPE } from "./tag-set";
import { decodeS3StartingToken, type S3ResumeToken } from "./token";

// ============================================================================
// The table
// ============================================================================

/** The reads of a bucket's settings, each with the client operation it sends. */
export const S3_BUCKET_SETTING_OPERATIONS = Object.freeze({
  "get-bucket-policy": "GetBucketPolicy",
  "get-bucket-lifecycle-configuration": "GetBucketLifecycleConfiguration",
  "get-bucket-cors": "GetBucketCors",
  "get-bucket-tagging": "GetBucketTagging",
  "get-bucket-encryption": "GetBucketEncryption",
  "get-object-lock-configuration": "GetObjectLockConfiguration",
  "get-public-access-block": "GetPublicAccessBlock",
  "get-bucket-notification-configuration": "GetBucketNotificationConfiguration",
} as const satisfies Readonly<Record<string, S3BucketSettingOperation>>);

export type S3BucketSettingKind = keyof typeof S3_BUCKET_SETTING_OPERATIONS;

const BUCKET_SETTING_KINDS = Object.keys(S3_BUCKET_SETTING_OPERATIONS) as readonly S3BucketSettingKind[];

const isBucketSettingKind = (kind: string): kind is S3BucketSettingKind =>
  Object.hasOwn(S3_BUCKET_SETTING_OPERATIONS, kind);

/**
 * What plan mode drafts nothing of and the agent is not offered: a bucket's settings, unfinished uploads, a sharing
 * link, which is a credential, and every write.
 */
export const isUndraftedKind = (kind: string): boolean =>
  isBucketSettingKind(kind) ||
  kind === "list-multipart-uploads" ||
  kind === "list-parts" ||
  kind === "presign" ||
  isS3Write(kind);

export type S3OperationKind =
  | "ls"
  | "presign"
  | "list-buckets"
  | "list-objects-v2"
  | "list-object-versions"
  | "list-multipart-uploads"
  | "list-parts"
  | "head-bucket"
  | "head-object"
  | "get-object-tagging"
  | "get-bucket-location"
  | "get-bucket-versioning"
  | S3BucketSettingKind
  | S3WriteKind
  | "preview"
  | "find";

export interface S3FlagSpec {
  readonly name: string;
  readonly takes: "value" | "boolean";
  readonly required?: true;
  /** A closed value set, for the reader and for completion. */
  readonly values?: readonly string[];
  readonly integer?: { readonly min: number; readonly max: number };
}

export interface S3CommandSpec {
  readonly service: "s3" | "s3api" | "studio";
  readonly operation: S3OperationKind;
  /** "[PATH]", "PATH", "PATH PATH" or "". */
  readonly arguments: string;
  readonly flags: readonly S3FlagSpec[];
}

function flag(spec: S3FlagSpec): S3FlagSpec {
  return Object.freeze({
    ...spec,
    ...(spec.values === undefined ? {} : { values: Object.freeze([...spec.values]) }),
    ...(spec.integer === undefined ? {} : { integer: Object.freeze({ ...spec.integer }) }),
  });
}

const BUCKET = flag({ name: "--bucket", takes: "value", required: true });
const KEY = flag({ name: "--key", takes: "value", required: true });
const VERSION_ID = flag({ name: "--version-id", takes: "value" });
const UPLOAD_ID = flag({ name: "--upload-id", takes: "value", required: true });
const COPY_SOURCE = flag({ name: "--copy-source", takes: "value", required: true });
const TAGGING = flag({ name: "--tagging", takes: "value", required: true });
const PREFIX = flag({ name: "--prefix", takes: "value" });
const DELIMITER = flag({ name: "--delimiter", takes: "value", values: ["/"] });
const ENCODING_TYPE = flag({ name: "--encoding-type", takes: "value", values: ["url"] });
const MAX_ITEMS = flag({ name: "--max-items", takes: "value", integer: { min: 1, max: S3_RESULT_MAX_ROWS } });
const STARTING_TOKEN = flag({ name: "--starting-token", takes: "value" });
const PAGE_SIZE = flag({ name: "--page-size", takes: "value", integer: { min: 1, max: S3_KEY_SCAN_MAX_COUNT } });

/** The seven names `preview --format` takes, the preview engine's formats. */
const S3_PREVIEW_FORMATS: readonly S3PreviewFormat[] = Object.freeze([
  "text",
  "json",
  "ndjson",
  "csv",
  "tsv",
  "parquet",
  "hex",
]);

function command(
  service: S3CommandSpec["service"],
  operation: S3OperationKind,
  args: string,
  flags: readonly S3FlagSpec[],
): S3CommandSpec {
  return Object.freeze({ service, operation, arguments: args, flags: Object.freeze([...flags]) });
}

/** The table as data, for the labels, completion and the generators. */
export const S3_COMMAND_TABLE: ReadonlyArray<S3CommandSpec> = Object.freeze([
  command("s3", "ls", "[PATH]", [
    flag({ name: "--recursive", takes: "boolean" }),
    PAGE_SIZE,
    flag({ name: "--human-readable", takes: "boolean" }),
    flag({ name: "--summarize", takes: "boolean" }),
    flag({ name: "--bucket-name-prefix", takes: "value" }),
  ]),
  command("s3", "presign", "PATH", [
    flag({ name: "--expires-in", takes: "value", integer: { min: 1, max: S3_LINK_MAX_SECONDS } }),
  ]),
  command("s3", "rm", "PATH", []),
  command("s3", "cp", "PATH PATH", []),
  command("s3", "mb", "PATH", []),
  command("s3", "rb", "PATH", []),
  command("s3api", "list-buckets", "", [PREFIX, MAX_ITEMS]),
  command("s3api", "list-objects-v2", "", [
    BUCKET,
    PREFIX,
    DELIMITER,
    ENCODING_TYPE,
    MAX_ITEMS,
    STARTING_TOKEN,
    PAGE_SIZE,
  ]),
  command("s3api", "list-object-versions", "", [BUCKET, PREFIX, DELIMITER, ENCODING_TYPE, MAX_ITEMS]),
  command("s3api", "list-multipart-uploads", "", [BUCKET, PREFIX, MAX_ITEMS]),
  command("s3api", "list-parts", "", [BUCKET, KEY, UPLOAD_ID, MAX_ITEMS]),
  command("s3api", "head-bucket", "", [BUCKET]),
  command("s3api", "head-object", "", [BUCKET, KEY, VERSION_ID]),
  command("s3api", "get-object-tagging", "", [BUCKET, KEY, VERSION_ID]),
  command("s3api", "get-bucket-location", "", [BUCKET]),
  command("s3api", "get-bucket-versioning", "", [BUCKET]),
  ...BUCKET_SETTING_KINDS.map((kind) => command("s3api", kind, "", [BUCKET])),
  command("s3api", "delete-object", "", [BUCKET, KEY, VERSION_ID]),
  command("s3api", "copy-object", "", [BUCKET, KEY, COPY_SOURCE]),
  command("s3api", "put-object-tagging", "", [BUCKET, KEY, VERSION_ID, TAGGING]),
  command("s3api", "abort-multipart-upload", "", [BUCKET, KEY, UPLOAD_ID]),
  command("studio", "preview", "PATH", [
    flag({ name: "--format", takes: "value", values: S3_PREVIEW_FORMATS }),
    flag({ name: "--columns", takes: "value" }),
    flag({ name: "--max-rows", takes: "value", integer: { min: 1, max: S3_RESULT_MAX_ROWS } }),
    flag({ name: "--schema", takes: "boolean" }),
    VERSION_ID,
  ]),
  command("studio", "find", "PATH", [
    flag({ name: "--name", takes: "value" }),
    flag({ name: "--larger-than", takes: "value" }),
    flag({ name: "--newer-than", takes: "value" }),
    MAX_ITEMS,
    STARTING_TOKEN,
  ]),
]);

/** The global options Studio reads: two the connection owns, checked against it, and four that change nothing. */
export const S3_ACCEPTED_GLOBAL_OPTIONS: readonly string[] = Object.freeze([
  "--endpoint-url",
  "--region",
  "--output",
  "--color",
  "--no-cli-pager",
  "--no-cli-auto-prompt",
]);

/** The value sets of the two no-op globals that take a value (the AWS CLI's own). */
export const S3_GLOBAL_OPTION_VALUES: Readonly<Record<"--output" | "--color", readonly string[]>> = Object.freeze({
  "--output": Object.freeze(["json", "text", "table", "yaml", "yaml-stream", "off"]),
  "--color": Object.freeze(["on", "off", "auto"]),
});

const BOOLEAN_NO_OPS: ReadonlySet<string> = new Set(["--no-cli-pager", "--no-cli-auto-prompt"]);

// ============================================================================
// The parse's types
// ============================================================================

export type S3ConsoleCommand =
  | {
      readonly kind: "ls";
      /** "" lists buckets. */
      readonly bucket: string;
      readonly prefix: string;
      readonly recursive: boolean;
      readonly pageSize: number;
      readonly humanReadable: boolean;
      readonly summarize: boolean;
      readonly bucketNamePrefix?: string;
      readonly maxItems: number;
    }
  | {
      readonly kind: "presign";
      readonly bucket: string;
      readonly key: string;
      /** How long the link works, in seconds. */
      readonly expiresIn: number;
    }
  | { readonly kind: "list-buckets"; readonly prefix?: string; readonly maxItems: number }
  | {
      readonly kind: "list-objects-v2";
      readonly bucket: string;
      readonly prefix: string;
      readonly delimiter: boolean;
      readonly maxItems: number;
      /** Whether --max-items was typed, which words the read-on notice. */
      readonly maxItemsGiven: boolean;
      readonly pageSize: number;
      readonly resume?: S3ResumeToken;
    }
  | {
      readonly kind: "list-object-versions";
      readonly bucket: string;
      readonly prefix: string;
      readonly delimiter: boolean;
      readonly maxItems: number;
    }
  | {
      readonly kind: "list-multipart-uploads";
      readonly bucket: string;
      readonly prefix: string;
      readonly maxItems: number;
    }
  | {
      readonly kind: "list-parts";
      readonly bucket: string;
      readonly key: string;
      readonly uploadId: string;
      readonly maxItems: number;
    }
  | { readonly kind: "head-bucket" | "get-bucket-location" | "get-bucket-versioning"; readonly bucket: string }
  | { readonly kind: S3BucketSettingKind; readonly bucket: string }
  | {
      readonly kind: "head-object" | "get-object-tagging";
      readonly bucket: string;
      readonly key: string;
      /** Absent: the latest version. */
      readonly versionId?: string;
    }
  | {
      readonly kind: "preview";
      readonly bucket: string;
      readonly key: string;
      readonly versionId?: string;
      readonly request: S3PreviewRequest;
    }
  | {
      readonly kind: "find";
      readonly bucket: string;
      readonly prefix: string;
      /** A pattern of `*` and `?` (`name-pattern.ts`). */
      readonly name?: string;
      /** In bytes; an object of exactly this size is not larger. */
      readonly largerThan?: number;
      readonly newerThan?: S3NewerThan;
      readonly maxItems: number;
      /** Whether --max-items was typed, which words the notice of a run it stopped. */
      readonly maxItemsGiven: boolean;
      readonly resume?: S3ResumeToken;
    }
  | S3WriteCommand;

/** A command that changes something on the server; its `bucket` and `key` are what it changes. */
export type S3WriteCommand =
  | (S3ObjectName & { readonly kind: "rm" | "delete-object" })
  | {
      readonly kind: "cp" | "copy-object";
      readonly source: S3ObjectName;
      readonly bucket: string;
      readonly key: string;
    }
  | (S3ObjectName & { readonly kind: "put-object-tagging"; readonly tags: readonly ObjectTag[] })
  | {
      readonly kind: "abort-multipart-upload";
      readonly bucket: string;
      readonly key: string;
      readonly uploadId: string;
    }
  | { readonly kind: "mb" | "rb"; readonly bucket: string };

export const isS3WriteCommand = (command: S3ConsoleCommand): command is S3WriteCommand => isS3Write(command.kind);

/** What --newer-than names: an age, counted back from the run's start, or an instant in epoch milliseconds. */
export type S3NewerThan = { readonly ageMs: number } | { readonly at: number };

/** What the parse is held to; a parse of the text alone, with no connection, passes {}. */
export interface S3ParseContext extends S3WriteStance {
  /** The connection's endpoint as `s3EndpointText` writes it (`connection-options.ts`); else undefined. */
  readonly endpoint?: string;
  /** The signing region; undefined with no connection. */
  readonly region?: string;
  /** The Bucket field; undefined with no connection and on a connection with no pin. */
  readonly pinnedBucket?: string;
  /** Reads the text as if the table held only the reads the agent may be offered (`isUndraftedKind`). */
  readonly draftedOnly?: true;
}

export interface ParsedS3Command {
  readonly command: S3ConsoleCommand;
  /**
   * The connection-owned globals that named the connection's own value, in the order typed (the matched-options
   * notice).
   */
  readonly matched: readonly ("--endpoint-url" | "--region")[];
  /** The no-op globals, in the order typed (the no-op options notice). */
  readonly noOps: readonly string[];
  /** 1-based line of the operation word. */
  readonly line: number;
}

export type S3RefusalCode =
  | ShellRefusalCode
  | "caret"
  | "assignment"
  | "too-large"
  | "empty"
  | "help"
  | "not-s3"
  | "aws-preview"
  | "aws-find"
  | "not-a-command"
  | "write-command"
  | "refused-command"
  | "nul-character"
  | "end-of-options"
  | "refused-option"
  | "connection-option"
  | "unknown-flag"
  | "abbreviated-flag"
  | "repeated-flag"
  | "flag-value"
  | "missing-value"
  | "dash-value"
  | "local-file"
  | "bad-value"
  | "bad-argument"
  | "bad-path"
  | "too-long"
  | "bucket-address"
  | "key-address"
  | "bad-token"
  | "pinned-bucket";

export interface S3Refusal {
  readonly code: S3RefusalCode;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export type S3ParseResult =
  { readonly ok: true; readonly parsed: ParsedS3Command } | { readonly ok: false; readonly refusal: S3Refusal };

// ============================================================================
// Sentences
// ============================================================================

const count = (n: number): string => n.toLocaleString("en-US");

/** A word the user typed, as a refusal may repeat it: at most 40 characters, cut between two of them. */
function bounded(text: string): string {
  const characters = Array.from(text);
  return characters.length > S3_ECHO_WORD_CHARS ? `${characters.slice(0, S3_ECHO_WORD_CHARS).join("")}...` : text;
}

/** A typed word as a sentence echoes it: never past its first =, whatever its role. */
const echo = (text: string): string => bounded(text.split("=")[0]);

/** The two sentences a command that reads one object refuses its path with. */
interface S3ObjectPathSentences {
  readonly needsObject: string;
  readonly onePath: string;
}

/** "a", "a and b", "a, b and c". */
export function joinWithAnd(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const TOO_LARGE = `The command is longer than ${count(S3_MAX_TEXT_BYTES)} bytes, the most an S3 command holds in Studio: shorten it.`;
const EMPTY =
  "The editor holds no command: write one, such as aws s3 ls s3://bucket/ or aws s3api head-object --bucket bucket --key key.";
const HELP = "Studio prints no help: the provider doc lists every command and flag Studio runs.";
const AWS_PREVIEW = "preview is Studio's own command, not the AWS CLI's: write it without aws.";
const AWS_FIND = "find is Studio's own command, not the AWS CLI's: write it without aws.";
const END_OF_OPTIONS = "-- is not read here: write each value after its option, with = when it begins with -.";
const operationsOf = (service: S3CommandSpec["service"], holds: (operation: string) => boolean = () => true): string =>
  joinWithAnd(
    S3_COMMAND_TABLE.filter((entry) => entry.service === service && holds(entry.operation)).map(
      (entry) => entry.operation,
    ),
  );
const CONSOLE_RUNS = `aws s3 ${operationsOf("s3")}, the aws s3api commands in the provider doc, preview and find`;
/** What a cp towards a local path is after, which the console never does. */
const DOWNLOAD_HINT = " To save an object as a file, use the object's Download in Studio.";
const ENDPOINT_SHAPE = "--endpoint-url takes a URL with http:// or https://, such as http://localhost:9000.";
const LS_ONE_PATH = "ls takes one path: write s3://bucket/prefix, in single quotes if it holds a space.";
const BUCKET_NAME_PREFIX_WITH_PATH =
  "--bucket-name-prefix applies only when ls lists buckets: write ls with no path to use it.";
const PAGE_SIZE_WITHOUT_PATH =
  "--page-size applies only when ls lists objects: Studio reads every bucket in one request.";
const PREVIEW_PATH: S3ObjectPathSentences = {
  needsObject: "preview needs an object: write preview s3://bucket/key.",
  onePath: "preview takes one path: write preview s3://bucket/key, in single quotes if it holds a space.",
};
const PRESIGN_PATH: S3ObjectPathSentences = {
  needsObject: "presign needs an object: write aws s3 presign s3://bucket/key.",
  onePath: "presign takes one path: write aws s3 presign s3://bucket/key, in single quotes if it holds a space.",
};
const RM_PATH: S3ObjectPathSentences = {
  needsObject:
    "rm needs an object: write aws s3 rm s3://bucket/key. To delete an empty bucket, run aws s3 rb s3://bucket.",
  onePath: "rm takes one path: write aws s3 rm s3://bucket/key, in single quotes if it holds a space.",
};
const CP_PATHS =
  "cp takes two paths, the source and then the destination: write aws s3 cp s3://bucket/key s3://bucket/key, in single quotes where one holds a space.";
const CP_NEEDS_SOURCE = "cp needs a source object: write aws s3 cp s3://bucket/key s3://bucket/key.";
const CP_NEEDS_DESTINATION = "cp needs a destination: write aws s3 cp s3://bucket/key s3://bucket/key.";
const CP_NAMELESS =
  "cp takes the copy's name from the source, and a source that ends with / gives none: write the destination's whole key with aws s3api copy-object.";
const COPY_ITSELF =
  "The source and the destination are the same object, so there is nothing to copy. To bring an older version back, name it: aws s3api copy-object with --copy-source 'BUCKET/KEY?versionId=ID'.";
const COPY_SOURCE_SHAPE =
  "--copy-source takes BUCKET/KEY, or BUCKET/KEY?versionId=ID for one version of it, with the key as it is, not percent-encoded.";
const oneBucketSentence = (verb: string): string => `${verb} takes one bucket: write aws s3 ${verb} s3://bucket.`;
const writePathSentence = (verb: string): string =>
  `${verb} takes a path that begins with s3://: Studio copies and deletes on the server alone, and never touches a local file.`;
const PRESIGN_DOT_SEGMENTS =
  "The path's key holds a . or .. segment, which a browser and curl resolve away before they ask for the object, so a link to it would not open.";
const FIND_NEEDS_BUCKET = "find needs a bucket: write find s3://bucket/prefix --name '*.csv'.";
const FIND_ONE_PATH = "find takes one path: write find s3://bucket/prefix, in single quotes if it holds a space.";
const FIND_NEEDS_FILTER =
  "find needs something to look for: write --name, --larger-than or --newer-than. To list every key, run aws s3 ls s3://bucket/ --recursive.";
const NAME_EMPTY = "--name takes a pattern, such as '*.csv': * stands for any text and ? for one character.";
const LARGER_THAN = "--larger-than takes a whole number of bytes, or one with KiB, MiB, GiB or TiB, such as 10MiB.";
const NEWER_THAN =
  "--newer-than takes an age, such as 30m, 24h or 7d, or a UTC date, such as 2026-12-01 or 2026-12-01T10:30:00Z.";
const BUCKET_SLASH = "--bucket takes a bucket name, which holds no /: write the key with --key.";
const BUCKET_TOO_LONG = `--bucket takes a name of at most ${count(S3_MAX_BUCKET_BYTES)} bytes.`;
const COLUMNS = "--columns takes a comma-separated list of column names.";
/** The preview's own repeat sentence spells the name, which a console refusal never quotes. */
const COLUMNS_REPEATED = "--columns names a column more than once: name each column once.";
const PATH_LOCAL_FILE =
  "The path begins with file:// or fileb://, which the AWS CLI reads as a local file and Studio never does: write s3://bucket/prefix.";
const S3_WRITE_VERBS: readonly string[] = ["rm", "cp", "mb", "rb", "mv", "sync", "website"];
const S3API_WRITE_PREFIXES: readonly string[] = [
  "put-",
  "delete-",
  "create-",
  "copy-",
  "upload-",
  "restore-",
  "abort-",
  "complete-",
  "write-",
  "update-",
  "rename-",
];

/** The writes Studio does not run and has another way to: what to run instead. */
const OTHER_WAYS: ReadonlyMap<string, string> = new Map([
  [
    "mv",
    "mv copies an object and then deletes it, and a run that stops between the two leaves both, so Studio does not run it: run aws s3 cp, look at the copy, and then run aws s3 rm.",
  ],
  ["create-bucket", "create-bucket is written aws s3 mb s3://bucket in Studio."],
  ["delete-bucket", "delete-bucket is written aws s3 rb s3://bucket in Studio."],
  [
    "delete-object-tagging",
    `delete-object-tagging is written aws s3api put-object-tagging in Studio, with --tagging '{"TagSet":[]}'.`,
  ],
]);

/** A write the table does not hold: the same on every connection, since no setting makes Studio run it. */
const otherWriteSentence = (verb: string): string =>
  OTHER_WAYS.get(verb) ??
  `${echo(verb)} writes, and is not one of the writes Studio runs, which are aws s3 ${operationsOf("s3", isS3Write)} and aws s3api ${operationsOf("s3api", isS3Write)}: run it with the AWS CLI or your server's own tools.`;

const S3API_REFUSED: ReadonlyMap<string, string> = new Map([
  [
    "get-object",
    "get-object writes the object to a local file, which the console never does: use the object's Download in Studio, or run preview s3://bucket/key to see its first rows.",
  ],
  [
    "get-object-attributes",
    "get-object-attributes is not read in this version: one of the servers Studio is verified on answers it with the whole object. Run aws s3api head-object for the size, ETag and storage class.",
  ],
  [
    "select-object-content",
    "select-object-content runs SQL on the server, which this version does not: run preview s3://bucket/key to see an object's first rows.",
  ],
  [
    "list-objects",
    "list-objects is the older listing: run list-objects-v2, which takes the same --bucket, --prefix and --delimiter.",
  ],
]);

const timeoutSentence = (option: string): string =>
  `${option} is refused: the connection's Query Timeout bounds every command.`;
const inputSentence = (option: string): string =>
  `${option} is refused: write each parameter as its own option, which Studio checks one by one.`;

/** Every global and operation-level CLI option Studio refuses wherever it stands. */
const REFUSED_GLOBALS: ReadonlyMap<string, string> = new Map([
  [
    "--profile",
    "--profile is refused: the Access key and Secret on the connection sign every request, and Studio reads no AWS profile or credentials file.",
  ],
  [
    "--no-sign-request",
    "--no-sign-request is refused: a connection with a blank Access key and Secret sends unsigned requests, and one with a key pair signs every request.",
  ],
  ["--ca-bundle", "--ca-bundle is refused: TLS is set on the connection, and Studio reads no local file."],
  ["--no-verify-ssl", "--no-verify-ssl is refused: TLS verification is set on the connection, never by a command."],
  ["--debug", "--debug is refused: it prints request headers and signatures, which Studio never shows."],
  [
    "--query",
    "--query is refused in this version: Studio shows the whole result as a grid and runs no JMESPath expression.",
  ],
  [
    "--no-paginate",
    `--no-paginate is refused: Studio reads at most ${count(S3_RESULT_MAX_ROWS)} rows per run and gives a --starting-token to read on.`,
  ],
  ["--version", "--version is refused: Studio runs one S3 command per run, not the AWS CLI."],
  ["--cli-read-timeout", timeoutSentence("--cli-read-timeout")],
  ["--cli-connect-timeout", timeoutSentence("--cli-connect-timeout")],
  ["--cli-binary-format", "--cli-binary-format is refused: no command Studio runs takes a blob value."],
  ["--cli-error-format", "--cli-error-format is refused: Studio words every error itself."],
  ["--cli-auto-prompt", "--cli-auto-prompt is refused: Studio runs the command as written and asks nothing."],
  ["--cli-input-json", inputSentence("--cli-input-json")],
  ["--cli-input-yaml", inputSentence("--cli-input-yaml")],
  [
    "--generate-cli-skeleton",
    "--generate-cli-skeleton is refused: the provider doc lists every option each command takes.",
  ],
]);

const S3API_OPERATIONS: readonly S3OperationKind[] = S3_COMMAND_TABLE.filter((entry) => entry.service === "s3api").map(
  (entry) => entry.operation,
);
const onePage = (of: string): string =>
  `Studio reads one page of ${of}, at most ${count(S3_RESULT_MAX_ROWS)} entries, and does not read on in this version.`;
const ONE_VERSION_PAGE = onePage("versions");

/** The operation flags Studio refuses, each refused only on the operations its row names. */
const REFUSED_FLAGS: ReadonlyArray<{
  readonly flags: readonly string[];
  readonly operations: readonly S3OperationKind[];
  readonly sentence: (flag: string) => string;
}> = [
  {
    flags: ["--request-payer"],
    operations: [
      "ls",
      "list-objects-v2",
      "list-object-versions",
      "list-multipart-uploads",
      "list-parts",
      "head-object",
      "get-object-tagging",
      ...S3_WRITE_KINDS,
    ],
    sentence: () =>
      "--request-payer is refused: it charges the request to your AWS account, and Studio is verified only on servers that bill no requests.",
  },
  {
    flags: ["--expected-bucket-owner"],
    operations: S3API_OPERATIONS,
    sentence: () =>
      "--expected-bucket-owner is refused: it checks an AWS account id, which the servers Studio is verified on do not carry.",
  },
  {
    flags: ["--optional-object-attributes"],
    operations: ["list-objects-v2", "list-object-versions"],
    sentence: () =>
      "--optional-object-attributes is refused: it asks for archive restore status, which Studio does not show in this version.",
  },
  {
    flags: ["--bucket-region"],
    operations: ["ls", "list-buckets"],
    sentence: () =>
      "--bucket-region is refused: the Region field on the connection decides the region every request is signed for.",
  },
  {
    flags: ["--sse-customer-algorithm", "--sse-customer-key", "--sse-customer-key-md5"],
    operations: ["head-object"],
    sentence: (name) =>
      `${name} is refused: Studio does not read objects encrypted with a customer-provided key in this version, and a key typed here would be kept in the query history.`,
  },
  {
    flags: ["--start-after"],
    operations: ["list-objects-v2"],
    sentence: () =>
      "--start-after is refused: with a delimiter some servers skip a whole folder after it, and others return an empty page. Use --starting-token to read on.",
  },
  {
    flags: ["--fetch-owner", "--no-fetch-owner"],
    operations: ["list-objects-v2"],
    sentence: (name) => `${name} is refused: some of the servers Studio is verified on send no owner.`,
  },
  {
    flags: ["--starting-token", "--page-size"],
    operations: ["list-object-versions"],
    sentence: (name) => `${name} is refused on list-object-versions: ${ONE_VERSION_PAGE}`,
  },
  {
    flags: ["--starting-token", "--page-size", "--continuation-token", "--max-buckets"],
    operations: ["list-buckets"],
    sentence: (name) => `${name} is refused on list-buckets: Studio reads every bucket in one request.`,
  },
  {
    flags: ["--continuation-token", "--max-keys"],
    operations: ["ls", "list-objects-v2"],
    sentence: (name) =>
      `${name} is refused: use --page-size for the page and --starting-token to read on, which Studio checks.`,
  },
  {
    flags: ["--key-marker", "--version-id-marker", "--max-keys"],
    operations: ["list-object-versions"],
    sentence: (name) => `${name} is refused: ${ONE_VERSION_PAGE}`,
  },
  {
    flags: ["--starting-token", "--page-size", "--key-marker", "--upload-id-marker", "--max-uploads"],
    operations: ["list-multipart-uploads"],
    sentence: (name) => `${name} is refused on list-multipart-uploads: ${onePage("uploads")}`,
  },
  {
    flags: ["--starting-token", "--page-size", "--part-number-marker", "--max-parts"],
    operations: ["list-parts"],
    sentence: (name) => `${name} is refused on list-parts: ${onePage("parts")}`,
  },
  {
    flags: ["--recursive"],
    operations: ["rm", "cp"],
    sentence: () =>
      "--recursive is refused: a write here names one object, so nothing changes that the command does not name. aws s3 ls s3://bucket/prefix --recursive lists the keys.",
  },
  {
    flags: ["--force"],
    operations: ["rb"],
    sentence: () =>
      "--force is refused: it deletes every object in the bucket first, and Studio deletes one object per command.",
  },
  {
    flags: ["--dryrun"],
    operations: ["rm", "cp"],
    sentence: () => "--dryrun is refused: Studio asks before it writes and names what would change.",
  },
  {
    flags: ["--bypass-governance-retention"],
    operations: ["delete-object"],
    sentence: () => "--bypass-governance-retention is refused: Studio deletes nothing a retention rule protects.",
  },
  {
    flags: ["--mfa"],
    operations: ["delete-object"],
    sentence: () => "--mfa is refused: a code typed here would be kept in the query history.",
  },
];

/** The sentence of a value outside a flag's closed set or bounds. */
const VALUE_SENTENCES: ReadonlyMap<string, string> = new Map([
  ["--delimiter", "--delimiter takes /, the one folder separator Studio reads."],
  ["--encoding-type", "--encoding-type takes url, which Studio always sends."],
  ["--format", `--format takes one of ${S3_PREVIEW_FORMATS.join(", ")}.`],
  [
    "--max-items",
    `--max-items takes a whole number from 1 to ${count(S3_RESULT_MAX_ROWS)}, the most rows a Studio result holds.`,
  ],
  [
    "--page-size",
    `--page-size takes a whole number from 1 to ${count(S3_KEY_SCAN_MAX_COUNT)}, the most keys S3 answers in one page.`,
  ],
  ["--max-rows", previewMaxRowsSentence(S3_RESULT_MAX_ROWS)],
  [
    "--expires-in",
    `--expires-in takes a whole number of seconds from 1 to ${count(S3_LINK_MAX_SECONDS)}, one hour, the longest a link Studio makes works.`,
  ],
  ["--output", "--output takes json, text, table, yaml, yaml-stream or off."],
  ["--color", "--color takes on, off or auto."],
]);

/** Where a bucket or a key was written, as a sentence names it. */
type BucketSubject = "--bucket" | "The path's bucket" | "--copy-source's bucket";
type KeySubject = "--key" | "The path's key" | "--copy-source's key";

const bucketAddressSentence = (subject: BucketSubject): string =>
  `${subject} is not a bucket name Studio addresses: a bucket name is 1 to 255 letters, digits, dots, hyphens or underscores, starting and ending with a letter or digit.`;
const keyAddressSentence = (subject: KeySubject): string =>
  `${subject} begins with /, and a measured S3 server read a different key for such a name, so Studio does not open it.`;
const writeDotSegmentsSentence = (subject: KeySubject): string =>
  `${subject} holds a . or .. segment, which a proxy may resolve to another object before the server reads it, so Studio writes to no such key.`;
const dotSegmentsSentence = (subject: KeySubject): string =>
  `${subject} names no object inside its bucket once its . and .. segments are resolved, and a server or proxy that resolves them would read something else, so Studio does not open it.`;
const tooLongSentence = (subject: string): string =>
  `${subject} is longer than ${count(S3_KEY_MAX_BYTES)} bytes, the longest key S3 allows: shorten it.`;
const uploadIdNeededSentence = (operation: string): string =>
  `${operation} needs --upload-id: write --upload-id followed by the id list-multipart-uploads shows under UploadId.`;
const UPLOAD_ID_TOO_LONG = `--upload-id is longer than ${count(S3_UPLOAD_ID_MAX_BYTES)} bytes, the longest Studio sends.`;
const VERSION_ID_EMPTY =
  "--version-id takes the id list-object-versions shows under VersionId, or null for the version written before versioning.";
const versionIdTooLongSentence = (subject: string): string =>
  `${subject} is longer than ${count(S3_VERSION_ID_MAX_BYTES)} bytes, the longest version id S3 gives.`;
const pinnedSentence = (pinned: string): string =>
  `The command names a bucket other than this connection's ${pinned}: the Bucket field on the connection decides which bucket Studio reads.`;
const tokenSentence = (operation: string): string =>
  `--starting-token is not a token Studio or the AWS CLI wrote for ${operation}: run the command again without it, and use the token the result's notice gives.`;
const nulSentence = (word: ShellWord): string =>
  `The word at line ${word.line}, column ${word.column + 1} holds a NUL character, which no command line can pass: open such an object from the Keys panel, where its Source tab reads it.`;

// ============================================================================
// Refusals and small readers
// ============================================================================

type Place = { readonly line: number; readonly column: number };

function refusal(code: S3RefusalCode, message: string, place?: Place): S3Refusal {
  return place === undefined ? { code, message } : { code, message, line: place.line, column: place.column };
}

const failed = (code: S3RefusalCode, message: string, place?: Place): S3ParseResult => ({
  ok: false,
  refusal: refusal(code, message, place),
});

/** A value or a path the AWS CLI would read from a local file, in any case. */
function namesLocalFile(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.startsWith("file://") || lower.startsWith("fileb://");
}

const INTEGER = /^[1-9][0-9]*$/;

const SIZE = /^(0|[1-9][0-9]*)(KiB|MiB|GiB|TiB)?$/;
const SIZE_UNITS: Readonly<Record<string, number>> = { KiB: 1_024, MiB: 1_024 ** 2, GiB: 1_024 ** 3, TiB: 1_024 ** 4 };

/** A size in bytes, or undefined for a text that is not one a number holds exactly. */
function sizeInBytes(text: string): number | undefined {
  const match = SIZE.exec(text);
  if (match === null) return undefined;
  const bytes = Number(match[1]) * (match[2] === undefined ? 1 : SIZE_UNITS[match[2]]);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

const AGE = /^([1-9][0-9]*)([mhd])$/;
const AGE_UNITS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
/** A century of days: past it an age names a time before any object, and the count is a slip of the hand. */
const AGE_MAX_MS = 36_500 * 86_400_000;
const UTC_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/;

/** What a --newer-than value names, or undefined for a text that is neither an age nor a day of the calendar. */
function newerThanOf(text: string): S3NewerThan | undefined {
  const age = AGE.exec(text);
  if (age !== null) {
    const ageMs = Number(age[1]) * AGE_UNITS[age[2]];
    return ageMs <= AGE_MAX_MS ? { ageMs } : undefined;
  }
  if (!UTC_DATE.test(text)) return undefined;
  const at = Date.parse(text);
  // Date.parse rolls 2026-02-30 over to March, so the instant is held to the text that named it.
  return Number.isNaN(at) || !new Date(at).toISOString().startsWith(text.replace("Z", "")) ? undefined : { at };
}

/** A typed `--endpoint-url` in the same form, or undefined when it is not an http(s) URL of a host and nothing else. */
function typedEndpoint(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.hostname === "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    return undefined;
  if (url.pathname !== "/" && url.pathname !== "") return undefined;
  const port = url.port === "" ? (url.protocol === "http:" ? 80 : 443) : Number(url.port);
  return `${url.protocol.slice(0, -1)}://${url.hostname}:${port}`;
}

// ============================================================================
// The service and the operation
// ============================================================================

interface Located {
  readonly spec: S3CommandSpec;
  /** The word that names the operation: the operation word, or `preview` itself. */
  readonly operationWord: ShellWord;
}

const specOf = (operation: S3OperationKind): S3CommandSpec =>
  S3_COMMAND_TABLE.find((entry) => entry.operation === operation) as S3CommandSpec;

/**
 * Where the service stands: `echoable` is false when the word before it is an option word with no `=`, so the
 * service word may be that option's typed value and a refusal names its place instead of its text.
 */
function locate(
  service: ShellWord,
  operation: ShellWord | undefined,
  afterAws: boolean,
  context: S3ParseContext,
  echoable: boolean,
): Located | S3Refusal {
  const name = service.text;
  if (name === "help") return refusal("help", HELP, service);
  if (name === "preview")
    return afterAws
      ? refusal("aws-preview", AWS_PREVIEW, service)
      : { spec: specOf("preview"), operationWord: service };
  if (name === "find")
    return afterAws ? refusal("aws-find", AWS_FIND, service) : { spec: specOf("find"), operationWord: service };
  if (name !== "s3" && name !== "s3api")
    return refusal(
      "not-s3",
      `${echoable ? echo(name) : `The word at line ${service.line}, column ${service.column + 1}`} is not S3: Studio's S3 console runs ${CONSOLE_RUNS}.`,
      service,
    );
  if (operation === undefined) return refusal("empty", EMPTY, service);
  const op = operation.text;
  if (op === "help") return refusal("help", HELP, operation);
  if (op === "preview") return refusal("aws-preview", AWS_PREVIEW, operation);
  if (op === "find") return refusal("aws-find", AWS_FIND, operation);
  const spec = S3_COMMAND_TABLE.find((entry) => entry.service === name && entry.operation === op);
  if (spec !== undefined && !(context.draftedOnly === true && isUndraftedKind(op))) {
    const refused = isS3Write(op) ? refuseWrite(op, context) : undefined;
    if (refused === undefined) return { spec, operationWord: operation };
    return refusal("write-command", op === "cp" ? `${refused}${DOWNLOAD_HINT}` : refused, operation);
  }
  if (name === "s3") {
    if (S3_WRITE_VERBS.includes(op)) return refusal("write-command", otherWriteSentence(op), operation);
    return refusal(
      "not-a-command",
      `${echo(op)} is not an aws s3 command Studio runs: it runs ${CONSOLE_RUNS}.`,
      operation,
    );
  }
  const special = S3API_REFUSED.get(op);
  if (special !== undefined) return refusal("refused-command", special, operation);
  if (S3API_WRITE_PREFIXES.some((prefix) => op.startsWith(prefix)))
    return refusal("write-command", otherWriteSentence(op), operation);
  return refusal(
    "not-a-command",
    `${echo(op)} is not an aws s3api command Studio runs in this version: it runs ${operationsOf("s3api")}.`,
    operation,
  );
}

// ============================================================================
// Options
// ============================================================================

interface ReadState {
  /** Each option given, by name: its value, or true for a boolean. */
  readonly values: Map<string, string | true>;
  /** The word each option was given in, for a refusal's place. */
  readonly words: Map<string, ShellWord>;
  readonly positionals: ShellWord[];
  readonly matched: ("--endpoint-url" | "--region")[];
  readonly noOps: string[];
}

interface Reading {
  readonly words: readonly ShellWord[];
  readonly serviceAt: number;
  readonly operationAt: number | undefined;
  readonly spec: S3CommandSpec;
  readonly context: S3ParseContext;
  readonly state: ReadState;
}

type Step = { readonly next: number } | { readonly refusal: S3Refusal };

const repeated = (name: string, word: ShellWord): Step => ({
  refusal: refusal("repeated-flag", `${name} is given twice: give it once.`, word),
});

/** A value option's value: after its =, or the next word, which the service and the operation never are. */
function readValue(
  r: Reading,
  at: number,
  name: string,
  inline: string | undefined,
): { readonly value: string; readonly next: number } | { readonly refusal: S3Refusal } {
  const word = r.words[at];
  let value: string;
  let next: number;
  if (inline !== undefined) {
    value = inline;
    next = at + 1;
  } else {
    const after = r.words[at + 1];
    if (after === undefined || at + 1 === r.serviceAt || at + 1 === r.operationAt)
      return { refusal: refusal("missing-value", `${name} takes a value: write it after ${name}.`, word) };
    if (after.text.startsWith("-"))
      return {
        refusal: refusal(
          "dash-value",
          `${name} takes a value, and the word after it begins with -, which the AWS CLI reads as an option: write ${name}= followed by the value to pass a value that begins with -.`,
          after,
        ),
      };
    value = after.text;
    next = at + 2;
  }
  if (namesLocalFile(value))
    return {
      refusal: refusal(
        "local-file",
        `${name} takes no value that begins with file:// or fileb://: the AWS CLI reads such a value from a local file, which Studio never does.`,
        word,
      ),
    };
  return { value, next };
}

/** A boolean takes no value: neither `=value` nor a bare `true` or `false` after it. */
function readBoolean(r: Reading, at: number, name: string, inline: string | undefined): Step {
  const word = r.words[at];
  const after = r.words[at + 1];
  const valueAfter =
    after !== undefined &&
    at + 1 !== r.serviceAt &&
    at + 1 !== r.operationAt &&
    !after.quoted &&
    (after.text === "true" || after.text === "false");
  if (inline !== undefined || valueAfter)
    return { refusal: refusal("flag-value", `${name} takes no value: write ${name} alone.`, word) };
  return { next: at + 1 };
}

/** A value's shape: its closed set, its whole-number bounds, the column list, and a bucket name's missing /. */
function checkValue(spec: S3FlagSpec, value: string, word: ShellWord): S3Refusal | undefined {
  const outside =
    (spec.values !== undefined && !spec.values.includes(value)) ||
    (spec.integer !== undefined && !(INTEGER.test(value) && Number(value) <= spec.integer.max));
  if (outside) return refusal("bad-value", VALUE_SENTENCES.get(spec.name) as string, word);
  if (spec.name === "--columns" && value.split(",").some((column) => column.trim() === ""))
    return refusal("bad-value", COLUMNS, word);
  if (spec.name === "--bucket" && value.includes("/")) return refusal("bad-value", BUCKET_SLASH, word);
  return undefined;
}

/** `--endpoint-url`, `--region`, `--output` and `--color`: checked against the connection or their value set. */
function readGlobalValue(r: Reading, at: number, name: string, inline: string | undefined): Step {
  const word = r.words[at];
  if (r.state.values.has(name)) return repeated(name, word);
  const read = readValue(r, at, name, inline);
  if ("refusal" in read) return read;
  const { context, state } = r;
  if (name === "--endpoint-url") {
    const typed = typedEndpoint(read.value);
    if (typed === undefined) return { refusal: refusal("bad-value", ENDPOINT_SHAPE, word) };
    if (context.endpoint !== undefined) {
      if (typed !== context.endpoint)
        return {
          refusal: refusal(
            "connection-option",
            `--endpoint-url names an address other than this connection's ${context.endpoint}: Host and Port on the connection decide where Studio connects.`,
            word,
          ),
        };
      state.matched.push("--endpoint-url");
    }
  } else if (name === "--region") {
    if (context.region !== undefined) {
      if (read.value !== context.region)
        return {
          refusal: refusal(
            "connection-option",
            `--region names a region other than this connection's ${context.region}: the Region field on the connection decides the region every request is signed for.`,
            word,
          ),
        };
      state.matched.push("--region");
    }
  } else {
    const allowed = S3_GLOBAL_OPTION_VALUES[name as "--output" | "--color"];
    if (!allowed.includes(read.value))
      return { refusal: refusal("bad-value", VALUE_SENTENCES.get(name) as string, word) };
    state.noOps.push(name);
  }
  state.values.set(name, read.value);
  return { next: read.next };
}

/** What a command takes, for the refusal of an option it does not. */
function optionsOf({ flags, arguments: paths }: S3CommandSpec): string {
  if (flags.length > 0) return joinWithAnd(flags.map((candidate) => candidate.name));
  return paths === "PATH PATH" ? "its two paths alone" : "its path alone";
}

/** One option word at `at`, and the word after it when that is its value. */
function readOption(r: Reading, at: number): Step {
  const word = r.words[at];
  const equals = word.text.indexOf("=");
  const name = equals < 0 ? word.text : word.text.slice(0, equals);
  const inline = equals < 0 ? undefined : word.text.slice(equals + 1);
  const { spec, state } = r;
  if (name === "--") return { refusal: refusal("end-of-options", END_OF_OPTIONS, word) };
  if (name === "--help" || name === "-h") return { refusal: refusal("help", HELP, word) };
  const global = REFUSED_GLOBALS.get(name);
  if (global !== undefined) return { refusal: refusal("refused-option", global, word) };
  const refusedFlag = REFUSED_FLAGS.find(
    (entry) => entry.flags.includes(name) && entry.operations.includes(spec.operation),
  );
  if (refusedFlag !== undefined) return { refusal: refusal("refused-option", refusedFlag.sentence(name), word) };
  if (BOOLEAN_NO_OPS.has(name)) {
    if (state.values.has(name)) return repeated(name, word);
    const step = readBoolean(r, at, name, inline);
    if ("refusal" in step) return step;
    state.values.set(name, true);
    state.noOps.push(name);
    return step;
  }
  if (S3_ACCEPTED_GLOBAL_OPTIONS.includes(name)) return readGlobalValue(r, at, name, inline);
  const own = spec.flags.find((candidate) => candidate.name === name);
  if (own === undefined) {
    const expansions = [...spec.flags.map((candidate) => candidate.name), ...S3_ACCEPTED_GLOBAL_OPTIONS].filter(
      (candidate) => name.length > 2 && name.startsWith("--") && candidate.startsWith(name),
    );
    if (expansions.length === 1)
      return {
        refusal: refusal(
          "abbreviated-flag",
          `${echo(name)} is an abbreviation, which Studio does not expand: write ${expansions[0]}.`,
          word,
        ),
      };
    return {
      refusal: refusal(
        "unknown-flag",
        `${spec.operation} takes no option ${echo(name)}: it takes ${optionsOf(spec)}.`,
        word,
      ),
    };
  }
  if (state.values.has(name)) return repeated(name, word);
  if (own.takes === "boolean") {
    const step = readBoolean(r, at, name, inline);
    if ("refusal" in step) return step;
    state.values.set(name, true);
    state.words.set(name, word);
    return step;
  }
  const read = readValue(r, at, name, inline);
  if ("refusal" in read) return read;
  const shape = checkValue(own, read.value, word);
  if (shape !== undefined) return { refusal: shape };
  state.values.set(name, read.value);
  state.words.set(name, word);
  return { next: read.next };
}

// ============================================================================
// Building the command
// ============================================================================

const textOf = (state: ReadState, name: string): string | undefined => {
  const value = state.values.get(name);
  return typeof value === "string" ? value : undefined;
};

/** A path word read by `readS3Path`, after the local-file rule. */
function readPathWord(word: ShellWord | undefined): { readonly bucket: string; readonly key: string } | S3Refusal {
  const text = word?.text ?? "";
  if (namesLocalFile(text)) return refusal("local-file", PATH_LOCAL_FILE, word);
  const path = readS3Path(text);
  if (!path.ok) return refusal("bad-path", path.message, word);
  return path;
}

const outsidePin = (bucket: string, context: S3ParseContext): boolean =>
  context.pinnedBucket !== undefined && bucket !== context.pinnedBucket;

function buildLs(r: Reading): S3ConsoleCommand | S3Refusal {
  const { state, context } = r;
  if (state.positionals.length > 1) return refusal("bad-argument", LS_ONE_PATH, state.positionals[1]);
  const pathWord = state.positionals[0];
  const path = readPathWord(pathWord);
  if ("code" in path) return path;
  const bucketNamePrefix = textOf(state, "--bucket-name-prefix");
  if (path.bucket !== "" && bucketNamePrefix !== undefined)
    return refusal("bad-argument", BUCKET_NAME_PREFIX_WITH_PATH, state.words.get("--bucket-name-prefix"));
  if (path.bucket === "" && state.values.has("--page-size"))
    return refusal("bad-argument", PAGE_SIZE_WITHOUT_PATH, state.words.get("--page-size"));
  if (utf8ByteLength(path.key) > S3_KEY_MAX_BYTES) return refusal("too-long", tooLongSentence("The path"), pathWord);
  if (bucketNamePrefix !== undefined && utf8ByteLength(bucketNamePrefix) > S3_KEY_MAX_BYTES)
    return refusal("too-long", tooLongSentence("--bucket-name-prefix"), state.words.get("--bucket-name-prefix"));
  if (path.bucket !== "" && bucketAddressRefusal(path.bucket) !== undefined)
    return refusal("bucket-address", bucketAddressSentence("The path's bucket"), pathWord);
  if (path.bucket !== "" && outsidePin(path.bucket, context))
    return refusal("pinned-bucket", pinnedSentence(context.pinnedBucket as string), pathWord);
  return {
    kind: "ls",
    bucket: path.bucket,
    prefix: path.key,
    recursive: state.values.has("--recursive"),
    pageSize: Number(textOf(state, "--page-size") ?? S3_KEY_SCAN_MAX_COUNT),
    humanReadable: state.values.has("--human-readable"),
    summarize: state.values.has("--summarize"),
    ...(bucketNamePrefix === undefined ? {} : { bucketNamePrefix }),
    maxItems: S3_RESULT_MAX_ROWS,
  };
}

/** The version a command names, none when it names none, or the refusal of its value. */
function readVersionId(state: ReadState): { readonly versionId?: string } | S3Refusal {
  const versionId = textOf(state, "--version-id");
  if (versionId === undefined) return {};
  if (versionId === "") return refusal("bad-value", VERSION_ID_EMPTY, state.words.get("--version-id"));
  if (utf8ByteLength(versionId) > S3_VERSION_ID_MAX_BYTES)
    return refusal("too-long", versionIdTooLongSentence("--version-id"), state.words.get("--version-id"));
  return { versionId };
}

/** A bucket and a key a command names at `word`, held to the length, the address and the pin. */
function heldObject(
  { bucket, key }: { readonly bucket: string; readonly key: string },
  word: ShellWord | undefined,
  context: S3ParseContext,
  subject: { readonly bucket: BucketSubject; readonly key: KeySubject; readonly whole: string } = PATH_SUBJECT,
): { readonly bucket: string; readonly key: string } | S3Refusal {
  if (utf8ByteLength(key) > S3_KEY_MAX_BYTES) return refusal("too-long", tooLongSentence(subject.whole), word);
  const verdict = objectAddressRefusal(bucket, key);
  if (verdict === "bucket-pattern") return refusal("bucket-address", bucketAddressSentence(subject.bucket), word);
  if (verdict === "key-dot-segments") return refusal("key-address", dotSegmentsSentence(subject.key), word);
  if (verdict !== undefined) return refusal("key-address", keyAddressSentence(subject.key), word);
  if (outsidePin(bucket, context))
    return refusal("pinned-bucket", pinnedSentence(context.pinnedBucket as string), word);
  return { bucket, key };
}

const PATH_SUBJECT = { bucket: "The path's bucket", key: "The path's key", whole: "The path" } as const;
const COPY_SOURCE_SUBJECT = {
  bucket: "--copy-source's bucket",
  key: "--copy-source's key",
  whole: "--copy-source's key",
} as const;

/** The one path of a command that works on one object: its bucket and key, checked. */
function readObjectPath(
  { state, context }: Reading,
  operationWord: ShellWord,
  sentences: S3ObjectPathSentences,
): { readonly bucket: string; readonly key: string } | S3Refusal {
  if (state.positionals.length === 0) return refusal("bad-argument", sentences.needsObject, operationWord);
  if (state.positionals.length > 1) return refusal("bad-argument", sentences.onePath, state.positionals[1]);
  const pathWord = state.positionals[0];
  const path = readPathWord(pathWord);
  if ("code" in path) return path;
  if (path.bucket === "" || path.key === "") return refusal("bad-argument", sentences.needsObject, pathWord);
  return heldObject(path, pathWord, context);
}

const holdsDotSegment = (key: string): boolean => key.split("/").some((segment) => segment === "." || segment === "..");

function buildPresign(r: Reading, operationWord: ShellWord): S3ConsoleCommand | S3Refusal {
  const path = readObjectPath(r, operationWord, PRESIGN_PATH);
  if ("code" in path) return path;
  if (holdsDotSegment(path.key)) return refusal("key-address", PRESIGN_DOT_SEGMENTS, r.state.positionals[0]);
  return { kind: "presign", ...path, expiresIn: Number(textOf(r.state, "--expires-in") ?? S3_LINK_DEFAULT_SECONDS) };
}

function buildPreview(r: Reading, operationWord: ShellWord): S3ConsoleCommand | S3Refusal {
  const { state } = r;
  const path = readObjectPath(r, operationWord, PREVIEW_PATH);
  if ("code" in path) return path;
  const format = textOf(state, "--format") as S3PreviewFormat | undefined;
  const columns = textOf(state, "--columns")
    ?.split(",")
    .map((column) => column.trim());
  // The preview checks the list again before its GET; here it is refused before the HEAD that precedes it.
  if (columns !== undefined && new Set(columns).size < columns.length)
    return refusal("bad-value", COLUMNS_REPEATED, state.words.get("--columns"));
  if (columns !== undefined && columns.length > S3_PREVIEW_LIMITS.maxColumns)
    return refusal(
      "bad-value",
      previewSentence("R-COLUMNS-MANY", { most: counted(S3_PREVIEW_LIMITS.maxColumns, "name", "names") }),
      state.words.get("--columns"),
    );
  const version = readVersionId(state);
  if ("code" in version) return version;
  const request: S3PreviewRequest = {
    ...(format === undefined ? {} : { format }),
    ...(columns === undefined ? {} : { columns }),
    maxRows: Number(textOf(state, "--max-rows") ?? S3_PREVIEW_DEFAULT_ROWS),
    ...(state.values.has("--schema") ? { schemaOnly: true } : {}),
  };
  return { kind: "preview", ...path, ...version, request };
}

function buildFind(r: Reading, operationWord: ShellWord): S3ConsoleCommand | S3Refusal {
  const { state, context } = r;
  if (state.positionals.length === 0) return refusal("bad-argument", FIND_NEEDS_BUCKET, operationWord);
  if (state.positionals.length > 1) return refusal("bad-argument", FIND_ONE_PATH, state.positionals[1]);
  const pathWord = state.positionals[0];
  const path = readPathWord(pathWord);
  if ("code" in path) return path;
  if (path.bucket === "") return refusal("bad-argument", FIND_NEEDS_BUCKET, pathWord);
  if (utf8ByteLength(path.key) > S3_KEY_MAX_BYTES) return refusal("too-long", tooLongSentence("The path"), pathWord);
  if (bucketAddressRefusal(path.bucket) !== undefined)
    return refusal("bucket-address", bucketAddressSentence("The path's bucket"), pathWord);
  if (outsidePin(path.bucket, context))
    return refusal("pinned-bucket", pinnedSentence(context.pinnedBucket as string), pathWord);
  const name = textOf(state, "--name");
  if (name === "") return refusal("bad-value", NAME_EMPTY, state.words.get("--name"));
  if (name !== undefined && utf8ByteLength(name) > S3_KEY_MAX_BYTES)
    return refusal("too-long", tooLongSentence("--name"), state.words.get("--name"));
  const size = textOf(state, "--larger-than");
  const largerThan = size === undefined ? undefined : sizeInBytes(size);
  if (size !== undefined && largerThan === undefined)
    return refusal("bad-value", LARGER_THAN, state.words.get("--larger-than"));
  const since = textOf(state, "--newer-than");
  const newerThan = since === undefined ? undefined : newerThanOf(since);
  if (since !== undefined && newerThan === undefined)
    return refusal("bad-value", NEWER_THAN, state.words.get("--newer-than"));
  if (name === undefined && largerThan === undefined && newerThan === undefined)
    return refusal("bad-argument", FIND_NEEDS_FILTER, operationWord);
  const startingToken = textOf(state, "--starting-token");
  const resume = startingToken === undefined ? undefined : decodeS3StartingToken(startingToken);
  if (startingToken !== undefined && resume === undefined)
    return refusal("bad-token", tokenSentence("find"), state.words.get("--starting-token"));
  return {
    kind: "find",
    bucket: path.bucket,
    prefix: path.key,
    ...(name === undefined ? {} : { name }),
    ...(largerThan === undefined ? {} : { largerThan }),
    ...(newerThan === undefined ? {} : { newerThan }),
    maxItems: Number(textOf(state, "--max-items") ?? S3_RESULT_MAX_ROWS),
    maxItemsGiven: state.values.has("--max-items"),
    ...(resume === undefined ? {} : { resume }),
  };
}

/**
 * A path of a write as it is written: with its s3://, since the AWS CLI reads a path without one as a local file, and
 * with no `.` or `..` segment.
 */
function readWritePath(
  word: ShellWord,
  operation: string,
): { readonly bucket: string; readonly key: string } | S3Refusal {
  if (!word.text.startsWith("s3://")) return refusal("bad-path", writePathSentence(operation), word);
  const path = readPathWord(word);
  if ("code" in path || !holdsDotSegment(path.key) || dotSegmentsLeaveBucket(path.key)) return path;
  return refusal("key-address", writeDotSegmentsSentence("The path's key"), word);
}

function buildRm(r: Reading, operationWord: ShellWord): S3ConsoleCommand | S3Refusal {
  const [word] = r.state.positionals;
  const written = word === undefined ? undefined : readWritePath(word, "rm");
  if (written !== undefined && "code" in written) return written;
  const path = readObjectPath(r, operationWord, RM_PATH);
  return "code" in path ? path : { kind: "rm", ...path };
}

/** `mb` and `rb`: a bucket and nothing in it. */
function buildBucketWrite(
  { state, context }: Reading,
  kind: "mb" | "rb",
  operationWord: ShellWord,
): S3ConsoleCommand | S3Refusal {
  const [word, extra] = state.positionals;
  if (word === undefined || extra !== undefined)
    return refusal("bad-argument", oneBucketSentence(kind), extra ?? operationWord);
  const path = readWritePath(word, kind);
  if ("code" in path) return path;
  if (path.bucket === "" || path.key !== "") return refusal("bad-argument", oneBucketSentence(kind), word);
  if (bucketAddressRefusal(path.bucket) !== undefined)
    return refusal("bucket-address", bucketAddressSentence("The path's bucket"), word);
  if (outsidePin(path.bucket, context))
    return refusal("pinned-bucket", pinnedSentence(context.pinnedBucket as string), word);
  return { kind, bucket: path.bucket };
}

/** `cp`: a destination that is a bucket or a folder takes the source's own name, as the AWS CLI does. */
function buildCp({ state, context }: Reading, operationWord: ShellWord): S3ConsoleCommand | S3Refusal {
  const [from, to, extra] = state.positionals;
  if (from === undefined || to === undefined || extra !== undefined)
    return refusal("bad-argument", CP_PATHS, extra ?? operationWord);
  const [read, target] = [readWritePath(from, "cp"), readWritePath(to, "cp")];
  if ("code" in read) return read;
  if (!to.text.startsWith("s3://")) return refusal("bad-path", `${writePathSentence("cp")}${DOWNLOAD_HINT}`, to);
  if ("code" in target) return target;
  if (read.bucket === "" || read.key === "") return refusal("bad-argument", CP_NEEDS_SOURCE, from);
  if (target.bucket === "") return refusal("bad-argument", CP_NEEDS_DESTINATION, to);
  const source = heldObject(read, from, context);
  if ("code" in source) return source;
  const folder = target.key === "" || target.key.endsWith("/");
  const name = source.key.slice(source.key.lastIndexOf("/") + 1);
  if (folder && name === "") return refusal("bad-argument", CP_NAMELESS, to);
  const copy = heldObject({ bucket: target.bucket, key: folder ? `${target.key}${name}` : target.key }, to, context);
  if ("code" in copy) return copy;
  if (source.bucket === copy.bucket && source.key === copy.key) return refusal("bad-argument", COPY_ITSELF, to);
  return { kind: "cp", source, ...copy };
}

/**
 * `--copy-source`, read as the AWS CLI reads it: a last `?versionId=` names a version, and all before it is the key. For
 * a key that holds `?versionId=` itself the CLI leaves the choice to the server.
 */
const COPY_SOURCE_VALUE = /^\/?([^/]+)\/([^]+(?=\?versionId=\S+$)|[^]+)(?:\?versionId=(\S+))?$/;

function readCopySource({ state, context }: Reading, operationWord: ShellWord): S3ObjectName | S3Refusal {
  const value = textOf(state, "--copy-source") ?? "";
  if (value === "")
    return refusal("bad-argument", `copy-object needs --copy-source: ${COPY_SOURCE_SHAPE}`, operationWord);
  const word = state.words.get("--copy-source");
  const match = COPY_SOURCE_VALUE.exec(value);
  if (match === null || value.startsWith("s3://")) return refusal("bad-value", COPY_SOURCE_SHAPE, word);
  const [, bucket, key, versionId] = match;
  const source = heldObject({ bucket, key }, word, context, COPY_SOURCE_SUBJECT);
  if ("code" in source) return source;
  if (holdsDotSegment(key)) return refusal("key-address", writeDotSegmentsSentence("--copy-source's key"), word);
  if (versionId !== undefined && utf8ByteLength(versionId) > S3_VERSION_ID_MAX_BYTES)
    return refusal("too-long", versionIdTooLongSentence("--copy-source's version id"), word);
  return { ...source, ...(versionId === undefined ? {} : { versionId }) };
}

/** One `s3api` write, its bucket, key and version checked. */
function s3apiWrite(
  r: Reading,
  kind: Extract<S3WriteKind, "delete-object" | "copy-object" | "put-object-tagging" | "abort-multipart-upload">,
  target: S3ObjectName,
  operationWord: ShellWord,
): S3ConsoleCommand | S3Refusal {
  if (holdsDotSegment(target.key))
    return refusal("key-address", writeDotSegmentsSentence("--key"), r.state.words.get("--key"));
  switch (kind) {
    case "delete-object":
      return { kind, ...target };
    case "copy-object": {
      const source = readCopySource(r, operationWord);
      if ("code" in source) return source;
      if (source.versionId === undefined && source.bucket === target.bucket && source.key === target.key)
        return refusal("bad-argument", COPY_ITSELF, r.state.words.get("--copy-source"));
      return { kind, source, ...target };
    }
    case "put-object-tagging": {
      const text = textOf(r.state, "--tagging");
      if (text === undefined)
        return refusal("bad-argument", `put-object-tagging needs --tagging: ${TAG_SET_SHAPE}`, operationWord);
      const tags = readTagSet(text);
      if (typeof tags === "string") return refusal("bad-value", tags, r.state.words.get("--tagging"));
      return { kind, ...target, tags };
    }
    case "abort-multipart-upload": {
      const upload = readUploadId(r, operationWord);
      return "code" in upload ? upload : { kind, ...target, ...upload };
    }
  }
}

/** The upload a command names, or the refusal of its id. */
function readUploadId({ spec, state }: Reading, operationWord: ShellWord): { readonly uploadId: string } | S3Refusal {
  const uploadId = textOf(state, "--upload-id") ?? "";
  if (uploadId === "") return refusal("bad-argument", uploadIdNeededSentence(spec.operation), operationWord);
  if (utf8ByteLength(uploadId) > S3_UPLOAD_ID_MAX_BYTES)
    return refusal("too-long", UPLOAD_ID_TOO_LONG, state.words.get("--upload-id"));
  return { uploadId };
}

function buildS3api(r: Reading, operationWord: ShellWord): S3ConsoleCommand | S3Refusal {
  const { spec, state, context } = r;
  const operation = spec.operation;
  if (state.positionals.length > 0) {
    const word = state.positionals[0];
    return refusal(
      "bad-argument",
      `${operation} takes every value after its option, and the word at line ${word.line}, column ${word.column + 1} stands alone: write it after the option it belongs to.`,
      word,
    );
  }
  const takesBucket = spec.flags.includes(BUCKET);
  const takesKey = spec.flags.includes(KEY);
  const bucket = textOf(state, "--bucket") ?? "";
  const key = textOf(state, "--key") ?? "";
  const prefix = textOf(state, "--prefix");
  if (takesBucket && bucket === "")
    return refusal(
      "bad-argument",
      `${operation} needs --bucket: write --bucket followed by the bucket's name.`,
      operationWord,
    );
  if (takesKey && key === "")
    return refusal(
      "bad-argument",
      `${operation} needs --key: write --key followed by the object's key.`,
      operationWord,
    );
  if (utf8ByteLength(bucket) > S3_MAX_BUCKET_BYTES)
    return refusal("too-long", BUCKET_TOO_LONG, state.words.get("--bucket"));
  if (utf8ByteLength(key) > S3_KEY_MAX_BYTES)
    return refusal("too-long", tooLongSentence("--key"), state.words.get("--key"));
  if (prefix !== undefined && utf8ByteLength(prefix) > S3_KEY_MAX_BYTES)
    return refusal("too-long", tooLongSentence("--prefix"), state.words.get("--prefix"));
  if (takesBucket) {
    const verdict = takesKey ? objectAddressRefusal(bucket, key) : bucketAddressRefusal(bucket);
    if (verdict === "bucket-pattern")
      return refusal("bucket-address", bucketAddressSentence("--bucket"), state.words.get("--bucket"));
    if (verdict === "key-dot-segments")
      return refusal("key-address", dotSegmentsSentence("--key"), state.words.get("--key"));
    if (verdict !== undefined) return refusal("key-address", keyAddressSentence("--key"), state.words.get("--key"));
  }
  const startingToken = textOf(state, "--starting-token");
  const resume = startingToken === undefined ? undefined : decodeS3StartingToken(startingToken);
  if (startingToken !== undefined && resume === undefined)
    return refusal("bad-token", tokenSentence(operation), state.words.get("--starting-token"));
  if (takesBucket && outsidePin(bucket, context))
    return refusal("pinned-bucket", pinnedSentence(context.pinnedBucket as string), state.words.get("--bucket"));
  const version = readVersionId(state);
  if ("code" in version) return version;
  const maxItems = Number(textOf(state, "--max-items") ?? S3_RESULT_MAX_ROWS);
  if (isBucketSettingKind(operation)) return { kind: operation, bucket };
  switch (operation) {
    case "list-buckets":
      return { kind: "list-buckets", ...(prefix === undefined ? {} : { prefix }), maxItems };
    case "list-objects-v2":
      return {
        kind: "list-objects-v2",
        bucket,
        prefix: prefix ?? "",
        delimiter: state.values.has("--delimiter"),
        maxItems,
        maxItemsGiven: state.values.has("--max-items"),
        pageSize: Number(textOf(state, "--page-size") ?? S3_KEY_SCAN_MAX_COUNT),
        ...(resume === undefined ? {} : { resume }),
      };
    case "list-object-versions":
      return {
        kind: "list-object-versions",
        bucket,
        prefix: prefix ?? "",
        delimiter: state.values.has("--delimiter"),
        maxItems,
      };
    case "list-multipart-uploads":
      return { kind: "list-multipart-uploads", bucket, prefix: prefix ?? "", maxItems };
    case "list-parts": {
      const upload = readUploadId(r, operationWord);
      return "code" in upload ? upload : { kind: "list-parts", bucket, key, maxItems, ...upload };
    }
    case "head-bucket":
    case "get-bucket-location":
    case "get-bucket-versioning":
      return { kind: operation, bucket };
    case "delete-object":
    case "copy-object":
    case "put-object-tagging":
    case "abort-multipart-upload":
      return s3apiWrite(r, operation, { bucket, key, ...version }, operationWord);
    default:
      return { kind: operation as "head-object" | "get-object-tagging", bucket, key, ...version };
  }
}

function build(r: Reading, operationWord: ShellWord): S3ConsoleCommand | S3Refusal {
  const help = r.state.positionals.find((word) => !word.quoted && word.text === "help");
  if (help !== undefined) return refusal("help", HELP, help);
  if (r.spec.operation === "ls") return buildLs(r);
  if (r.spec.operation === "presign") return buildPresign(r, operationWord);
  if (r.spec.operation === "rm") return buildRm(r, operationWord);
  if (r.spec.operation === "cp") return buildCp(r, operationWord);
  if (r.spec.operation === "mb" || r.spec.operation === "rb")
    return buildBucketWrite(r, r.spec.operation, operationWord);
  if (r.spec.operation === "preview") return buildPreview(r, operationWord);
  if (r.spec.operation === "find") return buildFind(r, operationWord);
  return buildS3api(r, operationWord);
}

// ============================================================================
// The parser
// ============================================================================

/** One S3 console command, or the first refusal in the parser's fixed order. */
export function parseS3Command(text: string, context: S3ParseContext): S3ParseResult {
  if (exceedsUtf8Bytes(text, S3_MAX_TEXT_BYTES)) return failed("too-large", TOO_LARGE);
  const read = s3Words(text);
  if (!read.ok) return { ok: false, refusal: read.refusal };
  const { lead, words } = read;
  const shape = s3CommandShape(words, text);
  if (shape.serviceAt === undefined) return failed("empty", EMPTY);
  const afterAws = lead.some((word) => !word.quoted && word.text === "aws");
  const operation = shape.operationAt === undefined ? undefined : words[shape.operationAt];
  const before = shape.serviceAt === 0 ? undefined : words[shape.serviceAt - 1];
  const echoable = before === undefined || !isOptionWord(before, text) || before.text.includes("=");
  const located = locate(words[shape.serviceAt], operation, afterAws, context, echoable);
  if ("code" in located) return { ok: false, refusal: located };
  for (const word of words) {
    if (word.text.includes("\u0000")) return failed("nul-character", nulSentence(word), word);
  }
  const state: ReadState = { values: new Map(), words: new Map(), positionals: [], matched: [], noOps: [] };
  const r: Reading = {
    words,
    serviceAt: shape.serviceAt,
    operationAt: shape.operationAt,
    spec: located.spec,
    context,
    state,
  };
  for (let at = 0; at < words.length;) {
    if (at === shape.serviceAt || at === shape.operationAt) {
      at += 1;
      continue;
    }
    const word = words[at];
    if (!isOptionWord(word, text)) {
      state.positionals.push(word);
      at += 1;
      continue;
    }
    const step = readOption(r, at);
    if ("refusal" in step) return { ok: false, refusal: step.refusal };
    at = step.next;
  }
  const built = build(r, located.operationWord);
  if ("code" in built) return { ok: false, refusal: built };
  return {
    ok: true,
    parsed: { command: built, matched: state.matched, noOps: state.noOps, line: located.operationWord.line },
  };
}
