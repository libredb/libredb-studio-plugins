/**
 * A blob's stored bytes as a file: `stat` is one HEAD, which says the size, the name, the type and the state of the
 * blob, and `read` one GET of exactly the range asked for, of exactly that state. The bytes are the stored ones: a
 * blob that is stored as gzip is handed over as gzip.
 *
 * The state is the ETag, which goes back as If-Match, and every answer must carry it and the size that was said, so a
 * blob that was replaced or deleted between two ranges is told apart from a file.
 */
import {
  CONTENT_TEXT_MAX,
  type ContentReadAnswer,
  type ContentReadRequest,
  type ContentStatAnswer,
} from "@libredb/provider-sdk/calls";
import type { Answer } from "./answer";
import type { Send } from "./client";
import { AzureError, isRefusal } from "./errors";
import type { BlobAddress } from "./names";
import { fileNameOf } from "./names";
import { BLOB_ARCHIVED, BLOB_ON_ITS_WAY } from "./refusals";

const REVISION = /^etag:([\x21\x23-\x7e]{1,128})$/;
const QUOTED = /^"([\x21\x23-\x7e]{1,128})"$/;
const RANGE = /^bytes (\d{1,16})-(\d{1,16})\/(\d{1,16})$/;

const UNSTATED =
  "The server names no size or no state of this blob, so a change between two reads would not be seen and the blob is not handed over.";
const NOT_STATED = "The state is not one a blob was said to be in, so nothing was read.";
const OTHER_RANGE = "The server answered another range than the one asked for, so nothing of it was taken.";

/** What a HEAD says of a blob's bytes. */
export interface Stated {
  readonly size: number | undefined;
  /** Without its quotes. */
  readonly etag: string | undefined;
  /** Why the bytes cannot be read now. */
  readonly closed: string | undefined;
}

export function statedBy({ headers }: Answer): Stated {
  const size = headers.get("content-length");
  const [, etag] = QUOTED.exec(headers.get("etag") ?? "") ?? [];
  const closed = headers.has("x-ms-archive-status")
    ? BLOB_ON_ITS_WAY
    : headers.get("x-ms-access-tier") === "Archive"
      ? BLOB_ARCHIVED
      : undefined;
  return { size: size !== undefined && /^\d{1,15}$/.test(size) ? Number(size) : undefined, etag, closed };
}

/** What a reader is about to take. */
export async function statBlob(send: Send, address: BlobAddress): Promise<ContentStatAnswer> {
  let answer: Answer;
  try {
    answer = await send({ row: "blob", ...address });
  } catch (error) {
    // A refusal of the sign-in itself is the connection's, and not the blob's.
    if (isRefusal(error) && (error.kind === "permission" || error.kind === "query")) {
      return { unavailable: error.message };
    }
    throw error;
  }
  const { size, etag, closed } = statedBy(answer);
  if (closed !== undefined) return { unavailable: closed };
  if (size === undefined || etag === undefined) return { unavailable: UNSTATED };
  const type = answer.headers.get("content-type") ?? "";
  return {
    size,
    revision: `etag:${etag}`,
    fileName: fileNameOf(address.blob),
    mediaType: type !== "" && type.length < CONTENT_TEXT_MAX.mediaType ? type : null,
  };
}

/** One range of the state `request` names, or that it is there no more. */
export async function readBlob(
  send: Send,
  address: BlobAddress,
  { revision, size, offset, length }: ContentReadRequest,
): Promise<ContentReadAnswer> {
  const [, etag] = REVISION.exec(revision) ?? [];
  if (etag === undefined) throw new AzureError("query", NOT_STATED);
  const to = Math.min(offset + length, size) - 1;
  let answer: Answer;
  try {
    answer = await send({ row: "bytes", ...address, from: offset, to, etag });
  } catch (error) {
    // Another state, no blob, and a range past the end of a shorter one.
    if (isRefusal(error) && [404, 412, 416].includes(error.status ?? 0)) return { changed: true };
    throw error;
  }
  const [, first, last, whole] = RANGE.exec(answer.headers.get("content-range") ?? "") ?? [];
  if (Number(first) !== offset || Number(last) !== to || answer.bytes.length !== to - offset + 1) {
    throw new AzureError("query", OTHER_RANGE);
  }
  if (statedBy(answer).etag !== etag || Number(whole) !== size) return { changed: true };
  return { bytes: answer.bytes };
}
