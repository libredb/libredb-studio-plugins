/**
 * A file put into a bucket (`objects.upload`, #196): what is under its name is looked at, the file is written whole by
 * one PutObject or in the parts of a multipart upload, and the answer says what became of the object it replaced.
 *
 * NOTHING IS OVERWRITTEN UNSEEN. A write names what a look saw under the name, nothing or an ETag, and carries it as
 * If-None-Match or If-Match. Measured 2026-12-23, RustFS, Silo, MinIO and Ceph hold a write to both, and Garage to
 * neither, so the object is looked at again right before a write that makes it. On Garage a change between that look and
 * a file sent whole goes unseen; every other server answers it, and it is `changed`. Garage ends an upload in parts whose
 * key is written or deleted meanwhile, so its finish is refused as an upload that is gone, and nothing is overwritten.
 *
 * THREE ENDS OF A WRITE that makes the object: `changed`, where its condition did not hold and nothing was written; an
 * error, where nothing was written for another reason; and `unconfirmed`, where the write was sent and what became of it
 * is not known (`outcomeIsOpen`), or where the object is not the size of the file. A lost answer is never raised, since
 * the host tells the reader of an error that nothing was stored.
 *
 * THE UPLOAD'S TEXT is the server's own upload id and nothing else, and a part's receipt is the SHA-256 it was sent with
 * and its ETag. Both come back from the browser and are read as untrusted: held to what this package can have answered,
 * and sent beside the bucket and the key the path names, so an id of another key's upload is one the server does not
 * know under this one.
 *
 * Every action asks the connection first (`refuseWrite`), then holds the name to the rules, the pinned bucket among them,
 * and refuses before anything is sent: a look answers the sentence, and every other action raises it.
 *
 * An abort leaves nothing behind on any server measured, a part cut off or still being sent at that moment included, so
 * nothing is listed after it.
 */
import {
  UPLOAD_NOTICES_MAX,
  UPLOAD_PART_BYTES,
  UPLOAD_TEXT_MAX,
  type UploadAnswerOf,
  type UploadChanged,
  type UploadExpected,
  type UploadRequest,
  type UploadUnconfirmed,
} from "@libredb/provider-sdk/calls";
import { utf8ByteLength } from "@libredb/provider-sdk/console";
import type { S3Operation, S3Surface } from "./client";
import { S3_UPLOAD_ID_MAX_BYTES } from "./console/constants";
import { type S3RunContext, send, stopIfCancelled } from "./console/run";
import { headIfThere, S3_WRITE_SENTENCES, writtenNotices } from "./console/writes";
import { S3_KEY_MAX_BYTES } from "./constants";
import { ETAG } from "./content";
import { outcomeIsOpen, S3_ERROR_SENTENCES, S3ServerError } from "./errors";
import type { ObjectHead } from "./headers";
import { asSentence, QueryError, RefusedBeforeSendError, S3Failure, withMore } from "./kinds";
import { bucketAddressRefusal, holdsLoneSurrogate, shownName, sourceAddressSentence, splitVirtualKey } from "./names";
import type { S3WriteClient, StoredPart, WriteCondition } from "./write-client";
import { refuseWrite, S3_UPLOAD } from "./write-policy";

/**
 * The most a file may have, 48 GiB, which the manifest states as the object kind's `maxBytes`: 6,144 of the 8 MiB parts
 * Studio's host cuts a file into. S3 takes 10,000 parts, but a finish names each with its checksum, and Ceph reads at
 * most 1 MiB of a finish, 6,322 parts: a larger file would be refused there only after all of it was sent.
 */
export const S3_UPLOAD_MAX_BYTES = 6_144 * UPLOAD_PART_BYTES;

const MEDIA_TYPE_MAX = 255;
/** `type/subtype` in the characters a header's token takes, and parameters in visible ASCII and spaces. */
const MEDIA_TYPE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+(?: *;[\x20-\x7e]*[\x21-\x7e])?$/;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
/** A SHA-256 in base64, the one spelling of its 32 bytes, a colon and an ETag. */
const RECEIPT = /^([A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=):([^]*)$/;
/** The most characters of an ETag that a receipt has room for beside the 44 of the checksum and the colon. */
const RECEIPT_ETAG_MAX = UPLOAD_TEXT_MAX.receipt - 45;

const LOOK_AGAIN = "Look at the object before you send the file again.";
const noFile = (key: string, why: string): string => `Studio puts no file under ${shownName(key)}: ${why}.`;

const S3_UPLOAD_SENTENCES = Object.freeze({
  noKey: "A file needs a name inside its bucket, and this names the bucket alone.",
  leadingSlash: (key: string): string =>
    noFile(key, "the key begins with /, and a measured S3 server stores such a key without it (Garage and RustFS)"),
  trailingSlash: (key: string): string =>
    noFile(key, "a key that ends with / is shown as a folder, so the file could not be opened"),
  dotSegment: (key: string): string =>
    noFile(
      key,
      "the key holds a . or .. segment, which a proxy may resolve to another object before the server reads it",
    ),
  tooLong: (key: string): string =>
    noFile(key, `the key is longer than ${S3_KEY_MAX_BYTES.toLocaleString("en-US")} bytes, the longest S3 allows`),
  halfCharacter: (key: string): string => noFile(key, "the key holds half of a character, which no server stores"),
  unstated:
    "The server sent no usable Content-Length or no usable ETag for the object that is there, so a change to it would go unseen and Studio puts no file in its place.",
  mediaType: (type: string): string =>
    `The type ${shownName(type)} is not one a Content-Type header can carry, so the file was not sent: it is type/subtype, with parameters after a semicolon, in at most ${MEDIA_TYPE_MAX} plain characters.`,
  notAnswered: (what: string): string => `The ${what} is not one this upload was answered, so nothing was sent.`,
  otherId: `The server began the upload under an id that Studio cannot send back, so no part of the file was sent. ${S3_ERROR_SENTENCES.openUploads}`,
  noReceipt: (number: number): string =>
    `The server stored part ${number.toLocaleString("en-US")} of the file without a usable ETag, which the upload is finished by.`,
  longEtag: (number: number, length: number): string =>
    `The server stored part ${number.toLocaleString("en-US")} of the file under an ETag of ${length.toLocaleString("en-US")} characters, and Studio carries at most ${RECEIPT_ETAG_MAX} of one to the finish of the upload.`,
  conflict: (key: string, bucket: string): string =>
    `Another write to ${shownName(key)} in bucket ${shownName(bucket)} ran while the upload was finished, so the server stored nothing (ConditionalRequestConflict), and it asks for every part again: send the file again.`,
  notReadBack: (why: string): string =>
    `The server says that the file is stored, but Studio could not read the object back. ${asSentence(why)} ${LOOK_AGAIN}`,
  otherSize: (stored: number | null, size: number): string =>
    `The server says that the file is stored, but ${stored === null ? "it sent no usable size for the object" : `the object it answers with has ${stored.toLocaleString("en-US")} bytes and the file ${size.toLocaleString("en-US")}`}. ${LOOK_AGAIN}`,
});

/** The object a file is put under. */
interface Target {
  readonly bucket: string;
  readonly key: string;
}

/** What an action that writes works with: the session's client of the writes among it. */
interface Upload {
  readonly surface: S3Surface;
  readonly writer: S3WriteClient;
  readonly target: Target;
  readonly context: S3RunContext;
}

type Before = ObjectHead | "marker" | null;

/** Why no file is put under `target`, on a connection whose Bucket field is `pin`; undefined where one may be. */
function targetRefusal({ bucket, key }: Target, pin: string | undefined): string | undefined {
  const refusal = bucketAddressRefusal(bucket);
  if (refusal !== undefined) return sourceAddressSentence(refusal, { bucket, key });
  if (pin !== undefined && bucket !== pin) return sourceAddressSentence("outside-pin", { bucket, key, pin });
  if (key === "") return S3_UPLOAD_SENTENCES.noKey;
  if (key.startsWith("/")) return S3_UPLOAD_SENTENCES.leadingSlash(key);
  if (key.endsWith("/")) return S3_UPLOAD_SENTENCES.trailingSlash(key);
  // A proxy or a server may read a backslash as a slash.
  if (key.split(/[/\\]/).some((segment) => segment === "." || segment === ".."))
    return S3_UPLOAD_SENTENCES.dotSegment(key);
  if (holdsLoneSurrogate(key)) return S3_UPLOAD_SENTENCES.halfCharacter(key);
  return utf8ByteLength(key) > S3_KEY_MAX_BYTES ? S3_UPLOAD_SENTENCES.tooLong(key) : undefined;
}

/** Holds what the browser sent back to what `answered` says this package can have answered. */
function requireAnswered(what: "revision" | "upload" | "receipt", answered: boolean): void {
  if (!answered) throw new RefusedBeforeSendError(S3_UPLOAD_SENTENCES.notAnswered(what));
}

/** The part a receipt says was stored; undefined for a text that is no receipt of this package. */
function partOfReceipt(receipt: string): StoredPart | undefined {
  const [, checksum, etag] = RECEIPT.exec(receipt) ?? [];
  return checksum !== undefined && etag !== undefined && ETAG.test(etag) ? { etag, checksum } : undefined;
}

const isUploadId = (id: string): boolean => VISIBLE_ASCII.test(id) && id.length <= S3_UPLOAD_ID_MAX_BYTES;

/** The condition a write carries for what it takes to be there. */
function conditionOf(expected: UploadExpected): WriteCondition {
  if (expected.state === "absent") return { absent: true };
  requireAnswered("revision", ETAG.test(expected.revision));
  return { etag: expected.revision };
}

/** The reader's own media type as a request carries it: none where the file states none. */
function typeOf(mediaType: string | null): { readonly mediaType?: string } {
  if (mediaType === null) return {};
  if (mediaType.length > MEDIA_TYPE_MAX || !MEDIA_TYPE.test(mediaType))
    throw new RefusedBeforeSendError(S3_UPLOAD_SENTENCES.mediaType(mediaType));
  return { mediaType };
}

/** Whether what is there is what the write takes it to be. */
function stands(before: Before, condition: WriteCondition): boolean {
  const isObject = before !== null && before !== "marker";
  return "etag" in condition ? isObject && before.etag === condition.etag : !isObject;
}

/** What becomes of the object that is there once a file takes its place, before anyone knows the file's own version. */
function replacedSentence({ versionId, versioned }: ObjectHead): string {
  if (versionId !== null)
    return `The object that is there is kept as version ${shownName(versionId)}, and the file becomes the object.`;
  return versioned
    ? "The object that is there is the version S3 calls null: it is kept where versioning is on for this bucket, and gone for good where it is suspended."
    : "The object that is there is gone for good once the file takes its place, unless the bucket keeps versions, which the server does not say it does.";
}

async function look(surface: S3Surface, target: Target, context: S3RunContext): Promise<UploadAnswerOf<"look">> {
  const head = await headIfThere(surface, target, context);
  if (head === null || head === "marker") return { there: null };
  if (head.size === null || head.etag === null || !ETAG.test(head.etag))
    return { refused: S3_UPLOAD_SENTENCES.unstated };
  return { there: { size: head.size, revision: head.etag, replaced: replacedSentence(head) } };
}

/** Whether a failed write says that what is there is not what its condition names. */
function isChanged(error: unknown, operation: S3Operation, condition: WriteCondition): boolean {
  if (!(error instanceof S3ServerError) || error.problem !== undefined) return false;
  const { code, status } = error;
  // By the status, since a 412 may come with no body, and so with no code.
  if (status === 412 || code === "PreconditionFailed") return true;
  // The object an If-Match names is gone.
  if (code === "NoSuchKey") return "etag" in condition;
  return code === "ConditionalRequestConflict" && operation === "PutObject";
}

/** Sends the write that makes the object: what it answers under `stored`, or how it ended otherwise. */
async function store<T>(
  { surface, target, context }: Upload,
  operation: "PutObject" | "CompleteMultipartUpload",
  condition: WriteCondition,
  request: () => Promise<T>,
): Promise<{ readonly stored: T } | UploadChanged | UploadUnconfirmed> {
  try {
    stopIfCancelled(context.call);
    return { stored: await request() };
  } catch (error) {
    if (isChanged(error, operation, condition)) return { changed: true };
    if (error instanceof S3ServerError && error.code === "ConditionalRequestConflict")
      throw new QueryError(S3_UPLOAD_SENTENCES.conflict(target.key, target.bucket));
    const failure = surface.fail(error, operation);
    if (outcomeIsOpen(error) && failure instanceof S3Failure) return { unconfirmed: failure.message };
    throw failure;
  }
}

/** What the reader is told of the object the file replaced, but for a sentence past the contract's bound. */
const noticesOf = (target: Target, before: Before, versionId: string | null): readonly string[] =>
  writtenNotices("file", target, before, versionId)
    .filter((sentence) => sentence.length <= UPLOAD_TEXT_MAX.sentence)
    .slice(0, UPLOAD_NOTICES_MAX);

async function whole(
  upload: Upload,
  { expected, mediaType, bytes }: Extract<UploadRequest, { action: "whole" }>,
): Promise<UploadAnswerOf<"whole">> {
  const { surface, writer, target, context } = upload;
  const condition = conditionOf(expected);
  const type = typeOf(mediaType);
  const before = await headIfThere(surface, target, context);
  if (!stands(before, condition)) return { changed: true };
  const answer = await store(upload, "PutObject", condition, () =>
    writer.putObject({ ...target, bytes, ...type, condition }, context.call),
  );
  return "stored" in answer ? { size: bytes.length, notices: noticesOf(target, before, answer.stored) } : answer;
}

async function begin(
  { surface, writer, target, context }: Upload,
  { expected, mediaType }: Extract<UploadRequest, { action: "begin" }>,
): Promise<UploadAnswerOf<"begin">> {
  const condition = conditionOf(expected);
  const type = typeOf(mediaType);
  if (!stands(await headIfThere(surface, target, context), condition)) return { changed: true };
  const uploadId = await send(surface, "CreateMultipartUpload", context.call, () =>
    writer.createMultipartUpload({ ...target, ...type }, context.call),
  );
  if (!isUploadId(uploadId)) throw new QueryError(S3_UPLOAD_SENTENCES.otherId);
  return { upload: uploadId };
}

async function part(
  { surface, writer, target, context }: Upload,
  { upload: uploadId, number, bytes }: Extract<UploadRequest, { action: "part" }>,
): Promise<UploadAnswerOf<"part">> {
  requireAnswered("upload", isUploadId(uploadId));
  const { etag, checksum } = await send(surface, "UploadPart", context.call, () =>
    writer.uploadPart({ ...target, uploadId }, number, bytes, context.call),
  );
  if (etag === null || !ETAG.test(etag)) throw new QueryError(S3_UPLOAD_SENTENCES.noReceipt(number));
  if (etag.length > RECEIPT_ETAG_MAX) throw new QueryError(S3_UPLOAD_SENTENCES.longEtag(number, etag.length));
  return { receipt: `${checksum}:${etag}` };
}

/**
 * Why the object that a finished upload made is not known to be the file, or undefined where it has the file's size.
 * No failure of this read is raised: the upload is finished, whatever becomes of it.
 */
async function otherThanTheFile({ surface, target, context }: Upload, size: number): Promise<string | undefined> {
  let head: ObjectHead;
  try {
    head = await surface.client.headObject(target.bucket, target.key, context.call);
  } catch (error) {
    const failure = surface.fail(error, "HeadObject");
    return S3_UPLOAD_SENTENCES.notReadBack(failure instanceof Error ? failure.message : String(failure));
  }
  return head.size === size ? undefined : S3_UPLOAD_SENTENCES.otherSize(head.size, size);
}

async function finish(
  upload: Upload,
  { upload: uploadId, expected, size, receipts }: Extract<UploadRequest, { action: "finish" }>,
): Promise<UploadAnswerOf<"finish">> {
  const { surface, writer, target, context } = upload;
  const condition = conditionOf(expected);
  requireAnswered("upload", isUploadId(uploadId));
  const stored = receipts.map(partOfReceipt).filter((part) => part !== undefined);
  requireAnswered("receipt", stored.length === receipts.length);
  const before = await headIfThere(surface, target, context);
  if (!stands(before, condition)) return { changed: true };
  const answer = await store(upload, "CompleteMultipartUpload", condition, () =>
    writer.completeMultipartUpload({ ...target, uploadId }, stored, condition, context.call),
  );
  if (!("stored" in answer)) return answer;
  const unconfirmed = await otherThanTheFile(upload, size);
  return unconfirmed === undefined ? { size, notices: noticesOf(target, before, answer.stored) } : { unconfirmed };
}

async function abort(
  { surface, writer, target, context }: Upload,
  { upload: uploadId }: Extract<UploadRequest, { action: "abort" }>,
): Promise<UploadAnswerOf<"abort">> {
  requireAnswered("upload", isUploadId(uploadId));
  try {
    await writer.abortMultipartUpload({ ...target, uploadId }, context.call);
  } catch (error) {
    // Gone already, which Ceph says of a key that holds nothing as NoSuchKey.
    if (error instanceof S3ServerError && (error.code === "NoSuchUpload" || error.code === "NoSuchKey"))
      return { aborted: true };
    const failure = surface.fail(error, "AbortMultipartUpload");
    throw failure instanceof S3Failure ? withMore(failure, S3_ERROR_SENTENCES.openUploads) : failure;
  }
  return { aborted: true };
}

/** What `request` answers, `path` being the one name of its object in the virtual key space. */
export async function answerS3Upload(
  surface: S3Surface,
  request: UploadRequest,
  path: string,
  context: S3RunContext,
): Promise<UploadAnswerOf<UploadRequest["action"]>> {
  const { options, writer } = surface;
  const target = splitVirtualKey(path);
  const refused = refuseWrite(S3_UPLOAD, options) ?? targetRefusal(target, options.pinnedBucket);
  if (refused !== undefined || writer === null) {
    const sentence = refused ?? S3_WRITE_SENTENCES.noWriter;
    if (request.action === "look") return { refused: sentence };
    throw new RefusedBeforeSendError(sentence);
  }
  const upload: Upload = { surface, writer, target, context };
  switch (request.action) {
    case "look":
      return look(surface, target, context);
    case "whole":
      return whole(upload, request);
    case "begin":
      return begin(upload, request);
    case "part":
      return part(upload, request);
    case "finish":
      return finish(upload, request);
    case "abort":
      return abort(upload, request);
  }
}
