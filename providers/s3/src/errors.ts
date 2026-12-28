/**
 * Every failure of an S3 request in the user's words.
 *
 * `toProviderError` is the one entry point. Rows are tried in order and the first match wins. Classification reads the
 * raw code, message, region and region header, and only a value a chosen sentence quotes passes `serverText` with the
 * connection's secret forms: Garage's only discriminator for an unknown key is a message that contains the access key
 * ID, so withholding before classifying would turn every Garage unknown key into a permission refusal. A code is
 * quoted only when it is a plain token, a region or a bucket only when it matches its pattern, a message only cut to 300
 * characters and only by E10, E30 and E33, and a request id only by E33. No raw value is stored on the error this
 * returns: its message is the finished sentence. Nothing is retried.
 *
 * A failed write also says what is known of its outcome: a failure that leaves open whether the server carried it out,
 * such as a deadline or a cancel once it was sent, says so and asks the reader to look before running it again.
 *
 * `S3ServerError` is internal: it extends `Error`, not `S3Failure`, so row E0a never passes it through. The
 * client notes the bucket, key, prefix and response cap of every failed request in a side table, so a transport
 * failure is worded with the names of its operation while it stays the same instance.
 */
import { S3_SETTING_READS } from "./bucket-settings";
import type { S3ClientContext, S3Operation } from "./client";
import {
  S3_BUCKET_PATTERN,
  S3_CLOCK_WINDOW_MS,
  S3_CURSOR_TOKEN_MAX_CHARS,
  S3_REGION_PATTERN,
  S3_SERVER_TEXT_CHARS,
  S3_XML_MAX_ELEMENTS,
} from "./constants";
import { isEgressRefusal } from "./egress";
import { firstHeader, type ObjectHead } from "./headers";
import {
  AuthenticationError,
  ConnectionError,
  DatabaseConfigError,
  QueryCancelledError,
  QueryError,
  S3Failure,
  TimeoutError,
  withMore,
} from "./kinds";
import { shownName } from "./names";
import { serverText } from "./server-text";
import { TransportError } from "./transport-failures";
import type { XmlRefusal } from "./xml";

/** What was wrong with an answer itself, found by the client before any code was read. */
export type S3AnswerProblem =
  | { readonly kind: "compressed"; readonly contentEncoding: string }
  | { readonly kind: "not-s3"; readonly xml?: XmlRefusal }
  | { readonly kind: "page"; readonly what: string }
  | { readonly kind: "token" };

/** One object as a request names it. */
export interface S3ObjectName {
  readonly bucket: string;
  readonly key: string;
  /** Absent: the object as it is now. */
  readonly versionId?: string;
}

export type S3Method = "GET" | "HEAD" | "PUT" | "POST" | "DELETE";

export interface S3ServerErrorFields {
  readonly operation: S3Operation;
  readonly method: S3Method;
  readonly status: number;
  /** From the XML `Code`, else `x-minio-error-code`. */
  readonly code?: string;
  /** The XML `Message`. */
  readonly message?: string;
  /** The XML `Region`. */
  readonly region?: string;
  /** The XML `BucketName`: the bucket the server looked for, which need not be `bucket` (row E16b). */
  readonly answeredBucket?: string;
  /** `x-amz-bucket-region`. */
  readonly bucketRegion?: string;
  /** The `date` header. */
  readonly serverDate?: string;
  readonly deleteMarker?: boolean;
  /** `x-amz-request-id`, else `x-request-id`. */
  readonly requestId?: string;
  /** Whether the request carried a continuation token. */
  readonly sentToken?: boolean;
  readonly bucket?: string;
  readonly key?: string;
  /** The version id sent: absent when the latest version was asked for. */
  readonly versionId?: string;
  readonly uploadId?: string;
  /** The list prefix sent, for E27. */
  readonly prefix?: string;
  /** The object a copy reads: `bucket` and `key` name the one it writes. */
  readonly source?: S3ObjectName;
  readonly problem?: S3AnswerProblem;
}

export class S3ServerError extends Error {
  declare readonly operation: S3Operation;
  declare readonly method: S3Method;
  declare readonly status: number;
  declare readonly code?: string;
  /** The server's `Message`; `Error.message` stays a fixed text, so no server text reaches a log through it. */
  declare readonly serverMessage?: string;
  declare readonly region?: string;
  declare readonly answeredBucket?: string;
  declare readonly bucketRegion?: string;
  declare readonly serverDate?: string;
  declare readonly deleteMarker?: boolean;
  declare readonly requestId?: string;
  declare readonly sentToken?: boolean;
  declare readonly bucket?: string;
  declare readonly key?: string;
  declare readonly versionId?: string;
  declare readonly uploadId?: string;
  declare readonly prefix?: string;
  declare readonly source?: S3ObjectName;
  declare readonly problem?: S3AnswerProblem;

  constructor(fields: S3ServerErrorFields) {
    super(`S3 ${fields.operation} answered HTTP ${fields.status}`);
    const { message, ...rest } = fields;
    Object.assign(this, rest, message === undefined ? {} : { serverMessage: message });
    this.name = "S3ServerError";
    Object.setPrototypeOf(this, S3ServerError.prototype);
  }
}

/** The fields an error was built from, the server's message under `message` again. */
export function fieldsOf(error: S3ServerError): S3ServerErrorFields {
  const fields: Record<string, unknown> = {};
  for (const name of [
    "operation",
    "method",
    "status",
    "code",
    "region",
    "answeredBucket",
    "bucketRegion",
    "serverDate",
    "deleteMarker",
    "requestId",
    "sentToken",
    "bucket",
    "key",
    "versionId",
    "uploadId",
    "prefix",
    "source",
    "problem",
  ] as const) {
    if (error[name] !== undefined) fields[name] = error[name];
  }
  if (error.serverMessage !== undefined) fields.message = error.serverMessage;
  return fields as unknown as S3ServerErrorFields;
}

/** The names and cap of the request a failure came from; the client notes them on every failure it passes on. */
export interface S3RequestNames {
  readonly bucket?: string;
  readonly key?: string;
  readonly prefix?: string;
  readonly capBytes?: number;
}

const REQUEST_NAMES = new WeakMap<object, S3RequestNames>();

/** Notes the names of the request a failure came from; the first note of one failure wins. */
export function noteRequestNames(error: unknown, names: S3RequestNames): void {
  if (typeof error === "object" && error !== null && !REQUEST_NAMES.has(error)) REQUEST_NAMES.set(error, names);
}

export interface S3FailureDetails {
  /** The session's lifetime: aborted by disconnect() (rows E0c and E3). */
  readonly lifetime?: AbortSignal;
  /** The signal the failed call ran under: a cancel's reason is the registry's QueryCancelledError (row E2). */
  readonly signal?: AbortSignal;
  /** The deadline the failed call ran under, for row E1. */
  readonly timeoutMs?: number;
  /** Whether a file was being put into a bucket: the reader ran no query and typed no upload id, so none is named. */
  readonly upload?: true;
}

interface Verb {
  /** `${op}`, given the shown bucket and key. */
  readonly op: (bucket: string, key: string) => string;
  /** `${action}`: the IAM action. */
  readonly action: string;
  /** The IAM action of a request that names a version, which a policy grants apart from the object's own. */
  readonly versionAction?: string;
  readonly noun: "bucket" | "object";
  /** Whether E20 names the bucket or object. */
  readonly named: boolean;
  /** Whether it changes something on the server. */
  readonly writes?: true;
  /** What to do where its outcome is not known; the console's "look before you run it again" when absent. */
  readonly open?: string;
}

/** "a bucket", "an object". */
function withArticle(noun: Verb["noun"]): string {
  return noun === "object" ? `an ${noun}` : `a ${noun}`;
}

/** How an upload nobody finished is found and ended. */
const OPEN_UPLOADS =
  "aws s3api list-multipart-uploads shows an upload that is still open, and aws s3api abort-multipart-upload ends it.";
const LOOK_AT_THE_FILE = "The file may be stored all the same: look at the object before you send the file again.";

const listBucket = (bucket: string): string => `list bucket ${bucket}`;
const readObject = (bucket: string, key: string): string => `read object ${key} in bucket ${bucket}`;

/** Each operation's words, IAM action and noun, in the order of `S3Operation`. */
export const S3_VERBS: Readonly<Record<S3Operation, Verb>> = Object.freeze({
  ListBuckets: { op: () => "list buckets", action: "s3:ListAllMyBuckets", noun: "bucket", named: false },
  HeadBucket: { op: listBucket, action: "s3:ListBucket", noun: "bucket", named: true },
  GetBucketLocation: {
    op: (bucket) => `read the location of bucket ${bucket}`,
    action: "s3:GetBucketLocation",
    noun: "bucket",
    named: true,
  },
  GetBucketVersioning: {
    op: (bucket) => `read the versioning of bucket ${bucket}`,
    action: "s3:GetBucketVersioning",
    noun: "bucket",
    named: true,
  },
  ListObjectsV2: { op: listBucket, action: "s3:ListBucket", noun: "bucket", named: true },
  ListObjectVersions: {
    op: (bucket) => `list object versions in bucket ${bucket}`,
    action: "s3:ListBucketVersions",
    noun: "bucket",
    named: true,
  },
  ListMultipartUploads: {
    op: (bucket) => `list unfinished uploads in bucket ${bucket}`,
    action: "s3:ListBucketMultipartUploads",
    noun: "bucket",
    named: true,
  },
  ListParts: {
    op: (bucket, key) => `list the parts of an upload of ${key} in bucket ${bucket}`,
    action: "s3:ListMultipartUploadParts",
    noun: "object",
    named: true,
  },
  HeadObject: {
    op: readObject,
    action: "s3:GetObject",
    versionAction: "s3:GetObjectVersion",
    noun: "object",
    named: true,
  },
  GetObject: {
    op: readObject,
    action: "s3:GetObject",
    versionAction: "s3:GetObjectVersion",
    noun: "object",
    named: true,
  },
  GetObjectTagging: {
    op: (_bucket, key) => `read the tags of object ${key}`,
    action: "s3:GetObjectTagging",
    // Measured on Silo and RustFS: a key granted s3:GetObjectVersionTagging alone is refused, and one granted
    // s3:GetObjectTagging alone reads a version's tags. S3 itself asks for the first.
    versionAction:
      "s3:GetObjectVersionTagging, or s3:GetObjectTagging on a server that checks that one, as Silo and RustFS do",
    noun: "object",
    named: true,
  },
  GetBucketPolicy: {
    op: (bucket) => `read the policy of bucket ${bucket}`,
    action: "s3:GetBucketPolicy",
    noun: "bucket",
    named: true,
  },
  GetBucketLifecycleConfiguration: {
    op: (bucket) => `read the lifecycle rules of bucket ${bucket}`,
    action: "s3:GetLifecycleConfiguration",
    noun: "bucket",
    named: true,
  },
  GetBucketCors: {
    op: (bucket) => `read the CORS rules of bucket ${bucket}`,
    action: "s3:GetBucketCORS",
    noun: "bucket",
    named: true,
  },
  GetBucketTagging: {
    op: (bucket) => `read the tags of bucket ${bucket}`,
    action: "s3:GetBucketTagging",
    noun: "bucket",
    named: true,
  },
  GetBucketEncryption: {
    op: (bucket) => `read the default encryption of bucket ${bucket}`,
    action: "s3:GetEncryptionConfiguration",
    noun: "bucket",
    named: true,
  },
  GetObjectLockConfiguration: {
    op: (bucket) => `read the object lock of bucket ${bucket}`,
    action: "s3:GetBucketObjectLockConfiguration",
    noun: "bucket",
    named: true,
  },
  GetPublicAccessBlock: {
    op: (bucket) => `read the public access block of bucket ${bucket}`,
    action: "s3:GetBucketPublicAccessBlock",
    noun: "bucket",
    named: true,
  },
  GetBucketNotificationConfiguration: {
    op: (bucket) => `read the event notifications of bucket ${bucket}`,
    action: "s3:GetBucketNotification",
    noun: "bucket",
    named: true,
  },
  DeleteObject: {
    op: (bucket, key) => `delete ${key} in bucket ${bucket}`,
    action: "s3:DeleteObject",
    versionAction: "s3:DeleteObjectVersion",
    noun: "object",
    named: true,
    writes: true,
  },
  CopyObject: {
    op: (bucket, key) => `write the copy ${key} in bucket ${bucket}`,
    action: "s3:PutObject, and for an object with tags s3:GetObjectTagging and s3:PutObjectTagging",
    noun: "object",
    named: true,
    writes: true,
  },
  PutObjectTagging: {
    op: (bucket, key) => `write the tags of ${key} in bucket ${bucket}`,
    action: "s3:PutObjectTagging",
    versionAction: "s3:PutObjectVersionTagging",
    noun: "object",
    named: true,
    writes: true,
  },
  AbortMultipartUpload: {
    op: (bucket, key) => `abort an upload of ${key} in bucket ${bucket}`,
    action: "s3:AbortMultipartUpload",
    noun: "object",
    named: true,
    writes: true,
  },
  PutObject: {
    op: (bucket, key) => `store ${key} in bucket ${bucket}`,
    action: "s3:PutObject",
    noun: "object",
    named: true,
    writes: true,
    open: LOOK_AT_THE_FILE,
  },
  CreateMultipartUpload: {
    op: (bucket, key) => `begin an upload of ${key} in bucket ${bucket}`,
    action: "s3:PutObject",
    noun: "object",
    named: true,
    writes: true,
    open: `An upload may have been left open: ${OPEN_UPLOADS}`,
  },
  UploadPart: {
    op: (bucket, key) => `store a part of ${key} in bucket ${bucket}`,
    action: "s3:PutObject",
    noun: "object",
    named: true,
    writes: true,
    open: "The part may be stored all the same; sending it again replaces it.",
  },
  CompleteMultipartUpload: {
    op: (bucket, key) => `finish the upload of ${key} in bucket ${bucket}`,
    action: "s3:PutObject",
    noun: "object",
    named: true,
    writes: true,
    open: LOOK_AT_THE_FILE,
  },
  CreateBucket: {
    op: (bucket) => `create bucket ${bucket}`,
    action: "s3:CreateBucket",
    noun: "bucket",
    named: true,
    writes: true,
  },
  DeleteBucket: {
    op: (bucket) => `delete bucket ${bucket}`,
    action: "s3:DeleteBucket",
    noun: "bucket",
    named: true,
    writes: true,
  },
});

/**
 * The ways out when a server reads the Host header's name as a bucket name. Measured on Ceph with `rgw_dns_name` set:
 * it does so for a host name that is not one of its own, and for `<bucket>.<own name>`, and never for an IP address; a
 * name added to `rgw_dns_name` counts only after the gateway restarts. AWS reads `<bucket>.s3.<region>.amazonaws.com`
 * the same way, and there only the second way is open.
 */
const HOST_WAYS_OUT =
  "connect by IP address, take the bucket out of Endpoint host if it holds one, or add the host name to the server's own names (rgw_dns_name on Ceph) and restart the server.";

/** Every sentence this mapping writes, frozen. */
export const S3_ERROR_SENTENCES = Object.freeze({
  timeout: (endpoint: string, op: string, duration: string): string =>
    `The S3 server at ${endpoint} did not answer ${op} within ${duration}; nothing was retried.`,
  cancelled: "The query was cancelled.",
  closed: "The connection was closed while a request to the S3 server was in flight.",
  tooLarge: (op: string, cap: string): string =>
    `The server's answer to ${op} passed ${cap}, the most Studio reads for it, so it was dropped; narrow the prefix.`,
  settingTooLarge: (op: string, cap: string): string =>
    `The server's answer to ${op} passed ${cap}, the most Studio reads for it, so it was dropped.`,
  uploadsTooLarge: (op: string, cap: string): string =>
    `The server's answer to ${op} passed ${cap}, the most Studio reads for it, so it was dropped: list-multipart-uploads with --prefix reads fewer, on MinIO and Silo those of one whole key.`,
  unwritable: (op: string): string =>
    `The server's answer to ${op} holds a character that XML cannot carry, such as a control character in a key, so no part of it can be read.`,
  bucketListTooLarge: (cap: string): string =>
    `The server's list of buckets passed ${cap}, the most Studio reads for it: set Bucket on the connection to read one bucket without listing them.`,
  bucketRegion: (region: string, signing: string): string =>
    `This bucket is in region ${region}, and this connection signs for ${signing}: set Region to ${region}.`,
  redirect: (op: string, status: number): string =>
    `The endpoint answered ${op} with a redirect (HTTP ${status}), which Studio does not follow. Check that Host and Port name the S3 API, not a web console: MinIO and RustFS serve their consoles on another port. An AWS bucket in another region answers this way when the server does not name the region: set Region to the bucket's region.`,
  unreachable: (endpoint: string, message: string): string =>
    `Could not reach the S3 server at ${endpoint}: ${message}`,
  compressed: (op: string, encoding: string): string =>
    `The server answered ${op} with a compressed body (${encoding}), which Studio does not decode: turn off compression in front of the S3 API.`,
  unsignedHeader:
    "The server refused a request header Studio did not sign. This is a defect in Studio; report it with the server's name and version.",
  signingRegion: (region: string, signing: string): string =>
    `This server expects requests signed for region ${region}, and this connection signs for ${signing}: set Region to ${region}.`,
  signingScope: (signing: string, message: string | undefined): string =>
    `The server refused this connection's signing scope (region ${signing}): check Region.${message === undefined ? "" : ` The server said: ${message}`}`,
  signature:
    "The server refused the request signature: check Secret access key. A proxy between Studio and the server that changes the Host header or the request path causes the same refusal.",
  unknownKey: "The server does not know this access key ID: check Access key ID.",
  skew: (minutes: number): string =>
    `This machine's clock and the server's differ by about ${minutes} minutes, more than the server accepts: correct the clock on this machine or on the server.`,
  skewUnmeasured:
    "This machine's clock and the server's differ by more than the server accepts: correct the clock on this machine or on the server.",
  anonymous: "This server takes no unsigned requests: fill in Access key ID and Secret access key.",
  hostAsBucket: (op: string, answered: string | undefined): string =>
    `The server answered ${op} with NoSuchBucket${answered === undefined ? "" : ` for bucket ${answered}`}, so it took the host name for a bucket name: ${HOST_WAYS_OUT}`,
  otherBucket: (bucket: string, answered: string | undefined): string =>
    `The server looked for ${answered === undefined ? "another bucket" : `bucket ${answered}`} when asked for bucket ${bucket}, so this does not say whether ${bucket} exists. A server answers this way when it takes the host name for a bucket name: ${HOST_WAYS_OUT}`,
  noBucket: (bucket: string): string => `The server has no bucket ${bucket}.`,
  deleteMarker: (key: string, bucket: string): string =>
    `The latest version of ${key} in bucket ${bucket} is a delete marker: the object was deleted.`,
  noKey: (key: string, bucket: string): string => `The server has no object ${key} in bucket ${bucket}.`,
  noVersion: (version: string, key: string, bucket: string): string =>
    `The server has no version ${version} of ${key} in bucket ${bucket}.`,
  noVersionToRead: (version: string, key: string, bucket: string): string =>
    `The server has no version ${version} of ${key} in bucket ${bucket} to read: there is none, or it is a delete marker.`,
  versionIsMarker: (version: string, key: string, bucket: string): string =>
    `Version ${version} of ${key} in bucket ${bucket} is a delete marker, so it holds nothing to read.`,
  versionIgnored: (
    version: string,
    key: string,
    bucket: string,
    way = "run the command without --version-id",
  ): string =>
    `The server named no version when asked for version ${version} of ${key} in bucket ${bucket}, so it keeps none and what it sent is the object as it is now: ${way}.`,
  versionOther: (answered: string, version: string, key: string, bucket: string): string =>
    `The server answered with version ${answered} when asked for version ${version} of ${key} in bucket ${bucket}, so Studio shows nothing of it.`,
  versionIdRefused: (version: string): string =>
    `The server refuses the version id ${version}: it is not one it gave out.`,
  uploadIdRefused: (upload: string): string => `The server refuses the upload id ${upload}: it is not one it gave out.`,
  noUpload: (upload: string, key: string, bucket: string): string =>
    `The server has no unfinished upload ${upload} of ${key} in bucket ${bucket}: it was completed or aborted, or never started, or its key or its bucket is another one.`,
  uploadGone: (key: string, bucket: string): string =>
    `The server no longer holds this upload of ${key} in bucket ${bucket}: it was completed or aborted, or another write to the object ended it. Look at the object before you send the file again.`,
  uploadRefused: (key: string, bucket: string): string =>
    `The server refuses the upload of ${key} in bucket ${bucket}: it is not one the server began.`,
  bytesNotAsSent: (op: string, code: string): string =>
    `The server refused to ${op}: the bytes did not arrive as they were sent (${code}). Send the file again.`,
  uploadCancelled: "The upload was cancelled.",
  abortUnknown: "The upload may be aborted all the same.",
  headNotFound: (key: string, bucket: string): string =>
    `The server answered 404 Not Found for ${key} in bucket ${bucket}: the object, or the bucket, does not exist.`,
  notS3: (op: string): string =>
    `The endpoint answered ${op} with something that is not an S3 answer: check that Port is the S3 API port (MinIO and RustFS serve their consoles on another port).`,
  deniedSigned: (op: string, action: string, noun: Verb["noun"], name: string | undefined): string =>
    name === undefined
      ? `This access key may not ${op} (${action}). The server answers the same way for ${withArticle(noun)} that does not exist.`
      : `This access key may not ${op} (${action}). The server answers the same way for ${withArticle(noun)} that does not exist, so this does not say that ${noun} ${name} exists.`,
  deniedUnsigned: (op: string, action: string, noun: Verb["noun"]): string =>
    `An unsigned request may not ${op} (${action}): fill in Access key ID and Secret access key, or check that the ${noun} allows anonymous reads. The server answers the same way for ${withArticle(noun)} that does not exist.`,
  deniedWrite: (op: string, action: string, locks: boolean, message: string | undefined): string =>
    `The server refused to ${op}: this access key may not do it (${action})${locks ? ", or a retention rule or a legal hold protects the object" : ""}.${message === undefined ? "" : ` The server said: ${message}`}`,
  deniedUnsignedWrite: (op: string, action: string): string =>
    `An unsigned request may not ${op} (${action}): fill in Access key ID and Secret access key.`,
  bucketNotEmpty: (bucket: string): string =>
    `Bucket ${bucket} is not empty, so nothing was deleted: aws s3 ls lists its objects, and aws s3api list-object-versions the older versions and delete markers that keep a bucket too.`,
  openUploads: OPEN_UPLOADS,
  outcomeUnknown: "The server may have carried it out all the same: look before you run it again.",
  notSent: "Nothing was sent.",
  deniedBucketListHint: "A key limited to some buckets works with one of them under Bucket.",
  page: (op: string, what: string): string =>
    `The server answered ${op} with ${what}, which a page cannot hold, so the page was not shown.`,
  tokenTooLong: `The server's continuation token is longer than ${S3_CURSOR_TOKEN_MAX_CHARS.toLocaleString("en-US")} characters, so Studio cannot read on past this point: narrow the prefix.`,
  cursorTooLong:
    "The position of the next page is too long for a Keys panel cursor, so the Keys panel cannot page past this point: narrow the prefix.",
  tokenRefused: "The server refused this page's continuation token: list this folder again from its start.",
  noVersions: "This server does not keep object versions: it answered 501 Not Implemented to ListObjectVersions.",
  notImplemented: (operation: string, op: string): string =>
    `This server does not implement ${operation}, so it cannot ${op}: it answered 501 Not Implemented.`,
  objectName: "The server refuses this object name: it holds characters or empty segments the server does not store.",
  dotSegment:
    "The server refuses a name with a . or .. segment or an empty segment, here in the key or the prefix: type it without such a segment.",
  archived: (key: string): string => `${key} is archived and must be restored before it can be read.`,
  overloaded: (code: string): string => `The server is overloaded (${code}); nothing was retried. Try again later.`,
  serverFailed: (op: string, code: string, message: string | undefined): string =>
    `The server failed while answering ${op} (${code}).${message === undefined ? "" : ` ${message}`}`,
  headBadRequest: (op: string, signing: string): string =>
    `The server refused ${op} with 400 Bad Request and no reason. Garage answers a wrong region this way: check Region (this connection signs for ${signing}).`,
  notS3Error: (status: number, op: string): string =>
    `The server answered HTTP ${status} to ${op} with a body that is not an S3 error document. Check that Host and Port name the S3 API.`,
  refused: (op: string, code: string, message: string | undefined, requestId: string | undefined): string =>
    `The server refused ${op}: ${code}${message === undefined ? "" : `: ${message}`}${requestId === undefined ? "" : ` (request id ${requestId})`}`,
  noReason: (status: number, op: string): string => `The server answered HTTP ${status} to ${op} with no reason.`,
});

const KIB = 1024;
const MIB = 1024 * 1024;
const CODE = /^[A-Za-z0-9.]{1,64}$/;
const REQUEST_ID = /^[A-Za-z0-9._:+=/-]{1,128}$/;
const ENCODING = /^[A-Za-z0-9._-]{1,64}$/;
const ANONYMOUS = /anonymous access/i;
const XML_ELEMENTS_CAP = `${S3_XML_MAX_ELEMENTS.toLocaleString("en-US")} XML elements`;

/** A deadline in seconds with at most one decimal, "1 second" in the singular and any other count in the plural. */
function seconds(ms: number): string {
  const count = Number((ms / 1000).toFixed(1));
  return count === 1 ? "1 second" : `${count} seconds`;
}

function capWords(bytes: number): string {
  if (bytes > 0 && bytes % MIB === 0) return `${bytes / MIB} MiB`;
  if (bytes > 0 && bytes % KIB === 0) return `${bytes / KIB} KiB`;
  return bytes === 1 ? "1 byte" : `${bytes.toLocaleString("en-US")} bytes`;
}

/** A value the failed request must carry: one the client never noted is a defect, never a sentence. */
function noted<T>(value: T | undefined, what: string, operation: S3Operation): T {
  if (value === undefined) throw new Error(`The S3 error mapping got a failed ${operation} with no ${what} noted.`);
  return value;
}

/**
 * The verb's words with its shown names. A verb asks only for the names it carries: ListBuckets for none, a bucket
 * verb for its bucket, an object verb for its bucket and key; a name a verb does not carry is passed as "" and never
 * read.
 */
function opWords(operation: S3Operation, names: { readonly bucket?: string; readonly key?: string }): string {
  const verb = S3_VERBS[operation];
  if (!verb.named) return verb.op("", "");
  const bucket = shownName(noted(names.bucket, "bucket", operation));
  return verb.op(bucket, verb.noun === "object" ? shownName(noted(names.key, "key", operation)) : "");
}

/** A server-named region, when it may be quoted. */
function quotableRegion(raw: string | undefined, context: S3ClientContext): string | undefined {
  return raw !== undefined && S3_REGION_PATTERN.test(raw) && serverText(raw, context.secretForms) === raw
    ? raw
    : undefined;
}

function codeWords(code: string | undefined, status: number, context: S3ClientContext): string {
  if (code === undefined) return `HTTP ${status}`;
  return CODE.test(code) && serverText(code, context.secretForms) === code ? code : "an unnamed code";
}

function messageWords(message: string | undefined, context: S3ClientContext): string | undefined {
  if (message === undefined || message === "") return undefined;
  return Array.from(serverText(message, context.secretForms)).slice(0, S3_SERVER_TEXT_CHARS).join("");
}

function requestIdWords(requestId: string | undefined, context: S3ClientContext): string | undefined {
  return requestId !== undefined &&
    REQUEST_ID.test(requestId) &&
    serverText(requestId, context.secretForms) === requestId
    ? requestId
    : undefined;
}

/** The bucket an answer names, when it may be quoted. */
function quotableBucket(raw: string, context: S3ClientContext): string | undefined {
  return S3_BUCKET_PATTERN.test(raw) && serverText(raw, context.secretForms) === raw ? shownName(raw) : undefined;
}

/** Garage's past-window refusal: "Date is too old", measured on v2.4.1 as "Bad request: Date is too old". */
const GARAGE_TOO_OLD = /^(Bad request: )?Date is too old$/;

function clockSkewMs(serverDate: string | undefined, clock: () => Date): number | undefined {
  if (serverDate === undefined) return undefined;
  const time = Date.parse(serverDate);
  return Number.isFinite(time) ? Math.abs(time - clock().getTime()) : undefined;
}

/** A ".", ".." or empty segment, the empty segment a trailing "/" leaves aside. */
function hasDotSegment(name: string | undefined): boolean {
  if (name === undefined) return false;
  const segments = name.split("/");
  if (segments[segments.length - 1] === "") segments.pop();
  return segments.some((segment) => segment === "" || segment === "." || segment === "..");
}

function timeoutError(
  op: string,
  operation: S3Operation,
  context: S3ClientContext,
  details: S3FailureDetails,
): TimeoutError {
  const ms = noted(details.timeoutMs, "deadline", operation);
  return new TimeoutError(S3_ERROR_SENTENCES.timeout(context.endpointText, op, seconds(ms)));
}

const isWrite = (operation: S3Operation): boolean => S3_VERBS[operation].writes === true;

/** An answer past `cap`, with the way out the operation has. */
function tooLargeSentence(operation: S3Operation, op: () => string, cap: string): string {
  if (operation === "ListBuckets") return S3_ERROR_SENTENCES.bucketListTooLarge(cap);
  if (operation === "ListMultipartUploads") return S3_ERROR_SENTENCES.uploadsTooLarge(op(), cap);
  if (Object.hasOwn(S3_SETTING_READS, operation) || isWrite(operation))
    return S3_ERROR_SENTENCES.settingTooLarge(op(), cap);
  return S3_ERROR_SENTENCES.tooLarge(op(), cap);
}

function transportFailure(
  error: TransportError,
  operation: S3Operation,
  names: S3RequestNames,
  context: S3ClientContext,
  details: S3FailureDetails,
): Error {
  const op = (): string => opWords(operation, names);
  switch (error.kind) {
    case "timeout":
      return timeoutError(op(), operation, context, details);
    case "aborted": {
      const reason: unknown = details.signal?.reason;
      if (reason instanceof QueryCancelledError) return reason;
      if (details.lifetime?.aborted === true) return new ConnectionError(S3_ERROR_SENTENCES.closed);
      // Neither a cancel nor a closed session aborted it: a defect, passed on unchanged.
      return error;
    }
    case "too-large": {
      const cap = capWords(noted(names.capBytes, "response cap", operation));
      return new QueryError(tooLargeSentence(operation, op, cap));
    }
    case "redirect": {
      const redirect = noted(error.redirect, "redirect status", operation);
      const region = quotableRegion(firstHeader(redirect.headers, "x-amz-bucket-region"), context);
      if (region !== undefined && region !== context.region)
        return new DatabaseConfigError(S3_ERROR_SENTENCES.bucketRegion(region, context.region));
      return new ConnectionError(S3_ERROR_SENTENCES.redirect(op(), redirect.status));
    }
    default:
      return new ConnectionError(S3_ERROR_SENTENCES.unreachable(context.endpointText, error.message));
  }
}

function denied(error: S3ServerError, op: string, context: S3ClientContext): string {
  const verb = S3_VERBS[error.operation];
  const name = !verb.named
    ? undefined
    : verb.noun === "bucket"
      ? shownName(noted(error.bucket, "bucket", error.operation))
      : shownName(noted(error.key, "key", error.operation));
  const action = error.versionId === undefined ? verb.action : (verb.versionAction ?? verb.action);
  if (isWrite(error.operation))
    return context.signs
      ? S3_ERROR_SENTENCES.deniedWrite(
          op,
          action,
          error.operation === "DeleteObject",
          messageWords(error.serverMessage, context),
        )
      : S3_ERROR_SENTENCES.deniedUnsignedWrite(op, action);
  const sentence = context.signs
    ? S3_ERROR_SENTENCES.deniedSigned(op, action, verb.noun, name)
    : S3_ERROR_SENTENCES.deniedUnsigned(op, action, verb.noun);
  return error.operation === "ListBuckets" ? `${sentence} ${S3_ERROR_SENTENCES.deniedBucketListHint}` : sentence;
}

/** The codes a copy fails with for the object it reads. */
const SOURCE_CODES: ReadonlySet<string | undefined> = new Set(["NoSuchKey", "NoSuchVersion", "InvalidObjectState"]);

/**
 * What a server calls bytes that are not those of the SHA-256 they were sent with: RustFS, Ceph and AWS, as it documents
 * it, the first, Garage the second, Silo and MinIO the third, and Silo, MinIO and Ceph the last of the hash a request is
 * signed with.
 */
const BYTES_NOT_AS_SENT: ReadonlySet<string> = new Set([
  "BadDigest",
  "InvalidDigest",
  "XAmzContentChecksumMismatch",
  "XAmzContentSHA256Mismatch",
]);

/** Rows E7b to E34, in order. */
function serverFailure(error: S3ServerError, context: S3ClientContext, details: S3FailureDetails): Error {
  if (error.source !== undefined && SOURCE_CODES.has(error.code)) {
    const { source, ...fields } = fieldsOf(error);
    return serverFailure(new S3ServerError({ ...fields, ...source }), context, details);
  }
  const op = opWords(error.operation, error);
  const b = (): string => shownName(noted(error.bucket, "bucket", error.operation));
  const k = (): string => shownName(noted(error.key, "key", error.operation));
  // A row that quotes a name applies only to a verb that carries it: the server chooses the code, so a code naming
  // something the verb does not carry falls through to the rows that quote the code.
  const verb = S3_VERBS[error.operation];
  const objectVerb = verb.noun === "object";
  const { status, code, problem } = error;
  const message = error.serverMessage ?? "";
  const signing = context.region;
  const sentence = S3_ERROR_SENTENCES;
  if (problem?.kind === "compressed") {
    const encoding = ENCODING.test(problem.contentEncoding) ? problem.contentEncoding : "an unnamed encoding";
    return new QueryError(sentence.compressed(op, encoding));
  }
  if (
    status === 400 &&
    ((code === "AccessDenied" && message.includes("not signed")) ||
      (code === "InvalidRequest" && message.includes("X-Amz-Content-Sha256")))
  )
    return new QueryError(sentence.unsignedHeader);
  if (context.signs) {
    const named = quotableRegion(error.region, context) ?? quotableRegion(error.bucketRegion, context);
    if (code === "AuthorizationHeaderMalformed" && named !== undefined && named !== signing)
      return new DatabaseConfigError(sentence.signingRegion(named, signing));
    const headRegion = quotableRegion(error.bucketRegion, context);
    if (
      error.method === "HEAD" &&
      (status === 301 || status === 400) &&
      code === undefined &&
      headRegion !== undefined &&
      headRegion !== signing
    )
      return new DatabaseConfigError(sentence.signingRegion(headRegion, signing));
  }
  if (code === "AuthorizationHeaderMalformed")
    return new DatabaseConfigError(sentence.signingScope(signing, messageWords(message, context)));
  if (
    code === "SignatureDoesNotMatch" ||
    (code === "AccessDenied" && message.startsWith("Forbidden: Invalid signature"))
  )
    return new AuthenticationError(sentence.signature);
  if (code === "InvalidAccessKeyId" || (code === "AccessDenied" && message.startsWith("Forbidden: No such key")))
    return new AuthenticationError(sentence.unknownKey);
  const skewMs = clockSkewMs(error.serverDate, context.clock);
  if (
    code === "RequestTimeTooSkewed" ||
    (code === "InvalidRequest" && GARAGE_TOO_OLD.test(message)) ||
    (status === 403 && code === undefined && skewMs !== undefined && skewMs > S3_CLOCK_WINDOW_MS)
  )
    return new AuthenticationError(
      skewMs === undefined ? sentence.skewUnmeasured : sentence.skew(Math.round(skewMs / 60_000)),
    );
  if (code === "AccessDenied" && ANONYMOUS.test(message)) return new AuthenticationError(sentence.anonymous);
  // ListBuckets names no bucket, so the bucket the server looked for can only be one it read from the host name.
  if (code === "NoSuchBucket" && error.operation === "ListBuckets")
    return new QueryError(
      sentence.hostAsBucket(
        op,
        error.answeredBucket === undefined ? undefined : quotableBucket(error.answeredBucket, context),
      ),
    );
  if (
    verb.named &&
    code === "NoSuchBucket" &&
    error.answeredBucket !== undefined &&
    error.answeredBucket !== noted(error.bucket, "bucket", error.operation)
  )
    return new QueryError(sentence.otherBucket(b(), quotableBucket(error.answeredBucket, context)));
  if (verb.named && (code === "NoSuchBucket" || (status === 404 && error.operation === "HeadBucket")))
    return new QueryError(sentence.noBucket(b()));
  if (error.uploadId !== undefined) {
    // Ceph answers NoSuchKey for an upload it does not hold, RustFS InvalidArgument for an id not in the form of its own.
    // Whole, unlike a name: MinIO's, Silo's and RustFS's ids are 124 characters, and the console takes at most 1,024 bytes.
    const u = JSON.stringify(error.uploadId);
    if (code === "NoSuchUpload" || code === "NoSuchKey")
      return new QueryError(details.upload ? sentence.uploadGone(k(), b()) : sentence.noUpload(u, k(), b()));
    if (code === "InvalidArgument" && !hasDotSegment(error.key))
      return new QueryError(details.upload ? sentence.uploadRefused(k(), b()) : sentence.uploadIdRefused(u));
  }
  if (objectVerb && error.versionId !== undefined) {
    // Ceph answers NoSuchKey for a version it does not hold and for a delete marker's own id alike.
    const v = shownName(error.versionId);
    if (code === "NoSuchVersion") return new QueryError(sentence.noVersion(v, k(), b()));
    // MinIO, Silo and RustFS name a delete marker only by the code when its tags are asked for.
    if (status === 405 && (error.deleteMarker === true || code === "MethodNotAllowed"))
      return new QueryError(sentence.versionIsMarker(v, k(), b()));
    if (status === 404 && (code === "NoSuchKey" || code === undefined))
      return new QueryError(sentence.noVersionToRead(v, k(), b()));
    if (code === "InvalidArgument" && !hasDotSegment(error.key)) return new QueryError(sentence.versionIdRefused(v));
  }
  if (objectVerb && status === 404 && error.deleteMarker === true)
    return new QueryError(sentence.deleteMarker(k(), b()));
  if (objectVerb && code === "NoSuchKey") return new QueryError(sentence.noKey(k(), b()));
  if (objectVerb && status === 404 && error.operation === "HeadObject" && code === undefined)
    return new QueryError(sentence.headNotFound(k(), b()));
  if (problem?.kind === "not-s3" && status >= 200 && status < 300)
    return new QueryError(
      problem.xml === "too-many"
        ? tooLargeSentence(error.operation, () => op, XML_ELEMENTS_CAP)
        : // Only a listing of keys holds one; elsewhere it is a server that does not speak S3.
          problem.xml === "character" && error.operation === "ListMultipartUploads"
          ? sentence.unwritable(op)
          : sentence.notS3(op),
    );
  if (code === "AccessDenied" || (status === 403 && code === undefined))
    return new QueryError(denied(error, op, context));
  if (problem?.kind === "page") return new QueryError(sentence.page(op, problem.what));
  if (problem?.kind === "token") return new QueryError(sentence.tokenTooLong);
  if (
    error.sentToken === true &&
    (code === "NotImplemented" || ((code === "InvalidArgument" || code === "InvalidRequest") && /token/i.test(message)))
  )
    return new QueryError(sentence.tokenRefused);
  if (code === "NotImplemented")
    return new QueryError(
      error.operation === "ListObjectVersions" ? sentence.noVersions : sentence.notImplemented(error.operation, op),
    );
  if (code === "XMinioInvalidObjectName") return new QueryError(sentence.objectName);
  if (code === "XMinioInvalidResourceName" || (code === "InvalidArgument" && hasDotSegment(error.key ?? error.prefix)))
    return new QueryError(sentence.dotSegment);
  if (code === "BucketNotEmpty" && error.operation === "DeleteBucket")
    return new QueryError(sentence.bucketNotEmpty(b()));
  if (objectVerb && code === "InvalidObjectState") return new QueryError(sentence.archived(k()));
  if (code === "SlowDown" || status === 503)
    return new ConnectionError(sentence.overloaded(codeWords(code, status, context)));
  if (status >= 500 && status <= 599)
    return new QueryError(sentence.serverFailed(op, codeWords(code, status, context), messageWords(message, context)));
  if (error.method === "HEAD" && status === 400 && code === undefined)
    return new QueryError(sentence.headBadRequest(op, signing));
  if (problem?.kind === "not-s3") return new QueryError(sentence.notS3Error(status, op));
  if (details.upload && error.method === "PUT" && code !== undefined && BYTES_NOT_AS_SENT.has(code))
    return new QueryError(sentence.bytesNotAsSent(op, code));
  if (code !== undefined)
    return new QueryError(
      sentence.refused(
        op,
        codeWords(code, status, context),
        messageWords(message, context),
        requestIdWords(error.requestId, context),
      ),
    );
  return new QueryError(sentence.noReason(status, op));
}

/** The codes of an error document in a success that a server sends with a 5xx or for its own time-out. */
const OPEN_IN_A_SUCCESS: ReadonlySet<string> = new Set(["InternalError", "ServiceUnavailable", "RequestTimeout"]);

/**
 * Why a HEAD that asked for version `versionId` does not answer it, or undefined when it does. A server that keeps no
 * versions ignores the id and answers for the object as it is now (Garage 2.4.1), which only its answer naming no
 * version tells; "null" is that object. An answer that names another version than the one asked for is none either.
 * `way` is what to do instead on such a server, the console's by default.
 */
export function versionMismatch(
  head: Pick<ObjectHead, "versionId" | "versioned">,
  { bucket, key, versionId }: { readonly bucket: string; readonly key: string; readonly versionId: string },
  way?: string,
): string | undefined {
  const answered = head.versionId ?? "null";
  if (versionId === answered) return undefined;
  const [asked, k, b] = [shownName(versionId), shownName(key), shownName(bucket)];
  return head.versioned
    ? S3_ERROR_SENTENCES.versionOther(shownName(answered), asked, k, b)
    : S3_ERROR_SENTENCES.versionIgnored(asked, k, b, way);
}

/**
 * Whether a failed write leaves open what became of it. A request that ended without an answer, an answer that cannot
 * be read and a server's own failure do; a refusal does not, nor a redirect, which carries nothing out. A TLS failure
 * counts as the first: the look before each write went over the same transport, so what fails here is seldom the
 * handshake, and an answer damaged on its way comes after the write.
 */
export function outcomeIsOpen(error: unknown): boolean {
  if (error instanceof TransportError) return error.kind !== "redirect";
  if (!(error instanceof S3ServerError)) return false;
  const { status, code, problem } = error;
  if (status < 300) return problem !== undefined || OPEN_IN_A_SUCCESS.has(code ?? "");
  return status >= 500 && status !== 501 && code !== "SlowDown";
}

/**
 * The one entry point: a failure of `operation` in the user's words, and of a write what is known of its outcome.
 */
export function toProviderError(
  error: unknown,
  operation: S3Operation,
  context: S3ClientContext,
  details: S3FailureDetails = {},
): unknown {
  const failure = failureOf(error, operation, context, details);
  const worded =
    details.upload && failure instanceof QueryCancelledError
      ? new QueryCancelledError(S3_ERROR_SENTENCES.uploadCancelled)
      : failure;
  if (!isWrite(operation) || !(worded instanceof S3Failure)) return worded;
  if (outcomeIsOpen(error)) {
    const { abortUnknown, outcomeUnknown } = S3_ERROR_SENTENCES;
    // The one write of an upload whose verb states no outcome of its own is the abort, which the console runs too.
    return withMore(worded, S3_VERBS[operation].open ?? (details.upload ? abortUnknown : outcomeUnknown));
  }
  // The wait for a permit ran out, so the write was never handed to the transport.
  return error instanceof DOMException ? withMore(worded, S3_ERROR_SENTENCES.notSent) : worded;
}

/**
 * The failure's own sentence. Rows E0a to E0d decide what is not a transport
 * failure or a server answer: a refusal of the call's egress service (`egress.ts`) and a failure of the package's own
 * classes (`S3Failure`) pass as the same instance; a permit wait the deadline ended is E1; any other rejection after
 * the session's lifetime ended is E3; anything else is a defect and is rethrown as the same value, never reworded.
 */
function failureOf(
  error: unknown,
  operation: S3Operation,
  context: S3ClientContext,
  details: S3FailureDetails,
): unknown {
  if (isEgressRefusal(error) || error instanceof S3Failure) return error;
  const names = typeof error === "object" && error !== null ? (REQUEST_NAMES.get(error) ?? {}) : {};
  if (error instanceof DOMException && error.name === "TimeoutError")
    return timeoutError(opWords(operation, names), operation, context, details);
  if (error instanceof TransportError) return transportFailure(error, operation, names, context, details);
  if (error instanceof S3ServerError) return serverFailure(error, context, details);
  if (details.lifetime?.aborted === true) return new ConnectionError(S3_ERROR_SENTENCES.closed);
  return error;
}
