/**
 * An object content call's bounds and the reading of its request's own members.
 *
 * `objects.content` hands over an object's stored bytes in ranges, so memory stays flat on both sides and each range has
 * a deadline of its own. A `stat` request asks what a reader is about to take: the size, and the package's own text for
 * the revision those bytes are. A `read` request then names that revision, the size `stat` answered for it and one
 * range, and the host holds each answer to exactly `min(length, size - offset)` bytes (`contentRangeBytes`).
 *
 * The size is in the request because the end of the object is the one thing that makes a shorter answer right. A check
 * that knew only the length would have to take every short answer on the package's word, and a file cut in the middle
 * would read as a whole one. With the size the host already holds, the host decides how long the answer is, and a short
 * range is refused by name wherever it is not the object's last. The size is the revision's, whatever the object holds
 * now, so a package that can no longer read exactly that revision's bytes answers `{ changed: true }` and no bytes.
 *
 * Browser-safe: it imports types and the defensive readers only.
 */
import { type OwnRead, readOwn, valueOf } from "./records";

/**
 * The most bytes one `read` request asks for: 4 MiB. Measured over loopback on 1 GiB, one range after another, 1 MiB
 * read 315 MiB/s, this 462 and 16 MiB 729, the process's peak memory 152, 172 and 203 MiB.
 */
export const CONTENT_CHUNK_MAX_BYTES = 4_194_304;

/**
 * The most UTF-16 code units each text of a content request and answer holds, as `String.length` counts them; none is
 * empty. The characters are not held here, a control character and a lone surrogate included: the host cleans a text
 * before it puts it anywhere, such as into a header.
 */
export const CONTENT_TEXT_MAX = Object.freeze({ version: 1_024, revision: 2_048, fileName: 1_024, mediaType: 1_024 });

/** Whether `value` is a text of 1 to `max` UTF-16 code units. */
export function isContentText(value: unknown, max: number): value is string {
  return typeof value === "string" && value !== "" && value.length <= max;
}

/** Whether `value` is a count of bytes: a non-negative safe integer. */
function isByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether `request` names a version: its own `version` is there, and is no data property of the value `undefined`. */
export function namesContentVersion(request: unknown): boolean {
  const version = memberOf(request, "version");
  return version.kind !== "absent" && !(version.kind === "data" && version.value === undefined);
}

/** The own property `key` of `request`, one whose reading throws read as an accessor, which no member may be. */
function memberOf(request: unknown, key: string): OwnRead {
  try {
    return readOwn(request, key);
  } catch {
    return { kind: "accessor" };
  }
}

/**
 * The names of the members of `request`, a content request, that are not what its action takes, in the request type's
 * order: an `action` that is neither `stat` nor `read`, with nothing more read; a stat's `version`, where it has one,
 * and a read's `revision`, each a text within its `CONTENT_TEXT_MAX`; a read's `size`, a count; its `offset`, a count
 * below the size, held to the size only where that is a count, so an empty object has no range to read; and its
 * `length`, a whole number from 1 to `CONTENT_CHUNK_MAX_BYTES`. A range may end past the object's end, which cuts its
 * answer. Each member is read by its own descriptor, so a getter is never called and nothing throws. The path and the
 * kind are held to the object model by `checkContentRequest`.
 */
export function contentRequestFaults(request: unknown): readonly string[] {
  const action = valueOf(memberOf(request, "action"));
  if (action === "stat") {
    const version = valueOf(memberOf(request, "version"));
    return !namesContentVersion(request) || isContentText(version, CONTENT_TEXT_MAX.version) ? [] : ["version"];
  }
  if (action !== "read") return ["action"];
  const faults: string[] = [];
  if (!isContentText(valueOf(memberOf(request, "revision")), CONTENT_TEXT_MAX.revision)) faults.push("revision");
  const size = valueOf(memberOf(request, "size"));
  if (!isByteCount(size)) faults.push("size");
  const offset = valueOf(memberOf(request, "offset"));
  if (!isByteCount(offset) || (isByteCount(size) && offset >= size)) faults.push("offset");
  const length = valueOf(memberOf(request, "length"));
  if (!isByteCount(length) || length < 1 || length > CONTENT_CHUNK_MAX_BYTES) faults.push("length");
  return faults;
}

/**
 * How many bytes `request`, a read `contentRequestFaults` finds nothing in, is answered with: its length, cut only by
 * the object's end.
 */
export function contentRangeBytes(request: {
  readonly size: number;
  readonly offset: number;
  readonly length: number;
}): number {
  return Math.min(request.length, request.size - request.offset);
}
