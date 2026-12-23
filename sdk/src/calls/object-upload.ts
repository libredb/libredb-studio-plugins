/**
 * An object upload call's bounds and the reading of its request's own members.
 *
 * `objects.upload` puts one file under an object's name, whole where it fits one part and otherwise in parts, each in a
 * call of its own, so memory stays flat on both sides and a part has a deadline of its own. The package keeps nothing
 * between two calls: what it must know again it writes into the text its `begin` answers, which the host hands back with
 * every later call.
 *
 * Every part but the last holds exactly `UPLOAD_PART_BYTES`, so a part's number says where it stands and the file's size
 * says how many there are. A part request carries the size for the reason a content read does: the end of the file is
 * the one thing that makes a shorter part right, so with it a short part is refused by name wherever it is not the last
 * (`uploadPartBytes`). A finish carries both the size and the receipts, so one with a part missing is refused by name.
 *
 * Browser-safe: it imports types and the defensive readers only.
 */
import { bytesLength, isBytes, isPlainRecord, type OwnRead, readOwn, valueOf } from "./records";
import type { UploadAction, UploadRequest } from "./types";

/** The bytes of every part but the last, and the most one `whole` request carries: 8 MiB. */
export const UPLOAD_PART_BYTES = 8_388_608;

/** The most parts one upload has, so the most receipts its finish carries. */
export const UPLOAD_PARTS_MAX = 10_000;

/**
 * The most UTF-16 code units each text of an upload request and answer holds, as `String.length` counts them; none is
 * empty, and a `sentence`, which is a `replaced`, a `refused` or a notice, is not blank. A sentence is held to a Test
 * Connection caution's length, since a dialog shows it. The characters are not held here, a control character and a lone
 * surrogate included: the package checks a media type before it sends it, and the host cleans a sentence before it shows
 * it.
 */
export const UPLOAD_TEXT_MAX = Object.freeze({
  revision: 2_048,
  mediaType: 1_024,
  upload: 2_048,
  receipt: 256,
  sentence: 4_096,
});

/** The most notices an upload that is done answers: the bound of a Test Connection check's cautions. */
export const UPLOAD_NOTICES_MAX = 16;

/** Whether `value` is a text of 1 to `max` UTF-16 code units. */
export function isUploadText(value: unknown, max: number): value is string {
  return typeof value === "string" && value !== "" && value.length <= max;
}

/** The own property `key` of `target`, one whose reading throws read as an accessor, which no member may be. */
function memberOf(target: unknown, key: string): OwnRead {
  try {
    return readOwn(target, key);
  } catch {
    return { kind: "accessor" };
  }
}

/** The actions of an upload in parts, sent only for a kind whose largest file one part cannot hold. */
const PART_ACTIONS: readonly unknown[] = Object.freeze(["begin", "part", "finish", "abort"]);

/** Whether `request` is one of an upload in parts of a kind whose files, of at most `maxBytes`, all fit one part. */
export function uploadNeedsNoParts(request: unknown, maxBytes: number): boolean {
  return maxBytes <= UPLOAD_PART_BYTES && PART_ACTIONS.includes(valueOf(memberOf(request, "action")));
}

/** Whether `value` is a whole number from `least` to `most`. */
function isWithin(value: unknown, least: number, most: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= least && value <= most;
}

const ARRAY_BUFFER = ArrayBuffer.prototype;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "buffer")?.get;
const bufferResizable = Object.getOwnPropertyDescriptor(ARRAY_BUFFER, "resizable")?.get;
const bufferDetached = Object.getOwnPropertyDescriptor(ARRAY_BUFFER, "detached")?.get;

/**
 * How many bytes `value` holds, where it is a `Uint8Array`, a subclass such as a Buffer or a view into a larger buffer
 * included, whose count cannot change after it is read; undefined otherwise. Memory shared with another thread and a
 * resizable buffer can hold another count when the package reads them, and a buffer transferred away reads as no bytes,
 * which would put an empty object in the file's place. Read from the internal slots, so an own `length` or `buffer` is
 * never read and nothing the value holds is called.
 */
export function uploadBytesLength(value: unknown): number | undefined {
  if (!isBytes(value)) return undefined;
  const buffer: unknown = typedArrayBuffer?.call(value);
  try {
    // Both getters throw for a SharedArrayBuffer, which has neither slot.
    if (bufferResizable?.call(buffer) !== false || bufferDetached?.call(buffer) !== false) return undefined;
  } catch {
    return undefined;
  }
  return bytesLength(value);
}

/**
 * Whether `value` is what a look answered of the target: exactly `{ state: "absent" }`, or exactly
 * `{ state: "revision", revision }` with a text within its `UPLOAD_TEXT_MAX`, so a record that says both is neither.
 */
function isExpected(value: unknown): boolean {
  try {
    if (!isPlainRecord(value)) return false;
    const state = valueOf(readOwn(value, "state"));
    const members = Reflect.ownKeys(value).length;
    if (state === "absent") return members === 1;
    const revision = valueOf(readOwn(value, "revision"));
    return state === "revision" && members === 2 && isUploadText(revision, UPLOAD_TEXT_MAX.revision);
  } catch {
    return false;
  }
}

/** Whether `value` is a list of exactly `count` receipts, each a text within its `UPLOAD_TEXT_MAX`, read by descriptor. */
function isReceipts(value: unknown, count: number): boolean {
  try {
    if (!Array.isArray(value) || value.length !== count) return false;
    for (let index = 0; index < count; index += 1) {
      if (!isUploadText(valueOf(readOwn(value, String(index))), UPLOAD_TEXT_MAX.receipt)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The members each action's request has, and it has no other: the SDK's `UploadRequest` forms. */
const REQUEST_MEMBERS: {
  readonly [Action in UploadAction]: readonly (keyof Extract<UploadRequest, { readonly action: Action }>)[];
} = Object.freeze({
  look: Object.freeze(["action", "path", "kind"] as const),
  whole: Object.freeze(["action", "path", "kind", "expected", "mediaType", "bytes"] as const),
  begin: Object.freeze(["action", "path", "kind", "expected", "mediaType", "size"] as const),
  part: Object.freeze(["action", "path", "kind", "upload", "size", "number", "bytes"] as const),
  finish: Object.freeze(["action", "path", "kind", "upload", "expected", "size", "receipts"] as const),
  abort: Object.freeze(["action", "path", "kind", "upload"] as const),
});

/** The own keys of `request` `members` does not name, a symbol by its text; undefined where they cannot be listed. */
function unstatedKeys(request: unknown, members: readonly string[]): readonly string[] | undefined {
  try {
    return Reflect.ownKeys(request as object)
      .filter((key) => typeof key === "symbol" || !members.includes(key))
      .map(String);
  } catch {
    return undefined;
  }
}

/** How many parts a file of `size` bytes has. */
function partsOf(size: number): number {
  return Math.ceil(size / UPLOAD_PART_BYTES);
}

/**
 * How many bytes part `number`, counted from 1, of a file of `size` bytes holds: `UPLOAD_PART_BYTES`, cut only by the
 * file's end. The host cuts the file by it, and `checkUploadRequest` holds each part to it. `size` and `number` are ones
 * a part request may carry; it checks neither.
 */
export function uploadPartBytes(part: { readonly size: number; readonly number: number }): number {
  return Math.min(UPLOAD_PART_BYTES, part.size - (part.number - 1) * UPLOAD_PART_BYTES);
}

/**
 * The names of the members of `request`, an upload request of a kind that takes files of at most `maxBytes`, that are
 * not what its action takes, in the request type's order: an `action` outside `UPLOAD_ACTIONS`, with nothing more read;
 * `expected`, one of its two closed forms; `mediaType`, a text or null; `upload`, a text; a whole's `bytes`, none up to
 * one part's and at most `maxBytes`; a begin's and a finish's `size`, over one part's bytes, since a smaller file goes
 * whole, and at most `maxBytes` and what `UPLOAD_PARTS_MAX` parts hold, and a part's the same; a part's `number`, from 1
 * to the last part its size has, held only where the size is one; a part's `bytes`, exactly that part's
 * (`uploadPartBytes`), held only where the number is one too; and a finish's `receipts`, one for each part of its size,
 * held only where the size is one. After them comes each own key the action's form does not state, a symbol by its
 * text, whatever it holds, so a request is never a mix of two forms; a request whose keys cannot be listed states none
 * of its form's members, so each of them is named. Each member is read by its own descriptor, so a getter is never
 * called and nothing throws. The path and the kind are held to the object model by `checkUploadRequest`.
 */
export function uploadRequestFaults(request: unknown, maxBytes: number): readonly string[] {
  const most = Math.min(maxBytes, UPLOAD_PARTS_MAX * UPLOAD_PART_BYTES);
  const member = (key: string): unknown => valueOf(memberOf(request, key));
  const faults: string[] = [];
  const hold = (key: string, admitted: boolean): void => {
    if (!admitted) faults.push(key);
  };
  const holdUpload = (): void => hold("upload", isUploadText(member("upload"), UPLOAD_TEXT_MAX.upload));
  const holdExpected = (): void => hold("expected", isExpected(member("expected")));
  const holdMediaType = (): void => {
    const mediaType = member("mediaType");
    hold("mediaType", mediaType === null || isUploadText(mediaType, UPLOAD_TEXT_MAX.mediaType));
  };
  const action = member("action") as UploadAction;
  switch (action) {
    case "look":
      break;
    case "whole":
      holdExpected();
      holdMediaType();
      hold("bytes", isWithin(uploadBytesLength(member("bytes")), 0, Math.min(UPLOAD_PART_BYTES, most)));
      break;
    case "begin":
      holdExpected();
      holdMediaType();
      hold("size", isWithin(member("size"), UPLOAD_PART_BYTES + 1, most));
      break;
    case "part": {
      holdUpload();
      const size = member("size");
      const sized = isWithin(size, UPLOAD_PART_BYTES + 1, most);
      hold("size", sized);
      if (!sized) break;
      const number = member("number");
      const numbered = isWithin(number, 1, partsOf(size));
      hold("number", numbered);
      if (numbered) hold("bytes", uploadBytesLength(member("bytes")) === uploadPartBytes({ size, number }));
      break;
    }
    case "finish": {
      holdUpload();
      holdExpected();
      const size = member("size");
      const sized = isWithin(size, UPLOAD_PART_BYTES + 1, most);
      hold("size", sized);
      if (sized) hold("receipts", isReceipts(member("receipts"), partsOf(size)));
      break;
    }
    case "abort":
      holdUpload();
      break;
    default:
      return ["action"];
  }
  const unstated = unstatedKeys(request, REQUEST_MEMBERS[action]);
  return unstated === undefined ? REQUEST_MEMBERS[action] : [...faults, ...unstated];
}
