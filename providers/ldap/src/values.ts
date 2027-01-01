/** Values of attributes as they are shown: a text as it is, other bytes in the form their attribute is known by. */
import { isUtf8 } from "node:buffer";
import { BOUNDS } from "./bounds";
import { holdsHash } from "./closed";

/** Attributes whose 16 bytes are a GUID. */
const GUIDS: ReadonlySet<string> = new Set([
  "objectguid",
  "schemaidguid",
  "attributesecurityguid",
  "invocationid",
  "parentguid",
  "netbootguid",
  "ms-ds-consistencyguid",
  "msexchmailboxguid",
  "msexcharchiveguid",
]);

/** Attributes whose bytes are a security identifier. */
const SIDS: ReadonlySet<string> = new Set([
  "objectsid",
  "sidhistory",
  "securityidentifier",
  "tokengroups",
  "tokengroupsglobalanduniversal",
  "tokengroupsnogcacceptable",
  "ms-ds-creatorsid",
]);

/** Attributes that hold a generalized time (RFC 4517, section 3.3.13). */
const WRITTEN_TIMES: ReadonlySet<string> = new Set([
  "createtimestamp",
  "modifytimestamp",
  "whencreated",
  "whenchanged",
  "pwdchangedtime",
  "pwdaccountlockedtime",
  "pwdlastsuccess",
  "authtimestamp",
  "krblastpwdchange",
  "krbpasswordexpiration",
  "krblastsuccessfulauth",
  "currenttime",
  "monitortimestamp",
]);

/** Attributes that count a hundred nanoseconds since 1601. */
const COUNTED_TIMES: ReadonlySet<string> = new Set([
  "pwdlastset",
  "lastlogon",
  "lastlogontimestamp",
  "lastlogoff",
  "accountexpires",
  "badpasswordtime",
  "lockouttime",
  "msds-userpasswordexpirytimecomputed",
  "creationtime",
]);

const WITHHELD_HASH = "(withheld: a password hash)";

function guidOf(bytes: Buffer): string | undefined {
  if (bytes.length !== 16) return undefined;
  const hex = (from: number, to: number): string => bytes.toString("hex", from, to);
  // The first three groups are numbers, which stand with their lowest byte in front.
  const numbers = Buffer.from([3, 2, 1, 0, 5, 4, 7, 6].map((at) => bytes[at] as number)).toString("hex");
  return `${numbers.slice(0, 8)}-${numbers.slice(8, 12)}-${numbers.slice(12)}-${hex(8, 10)}-${hex(10, 16)}`;
}

function sidOf(bytes: Buffer): string | undefined {
  const count = bytes[1] ?? 0;
  if (bytes[0] !== 1 || bytes.length !== 8 + 4 * count) return undefined;
  const parts = Array.from({ length: count }, (_, at) => bytes.readUInt32LE(8 + 4 * at));
  return ["S", 1, bytes.readUIntBE(2, 6), ...parts].join("-");
}

const isText = (bytes: Buffer): boolean => isUtf8(bytes) && !bytes.includes(0);

/** `bytes` as a text, or undefined where they are none. */
export const textOf = (bytes: Buffer): string | undefined => (isText(bytes) ? bytes.toString("utf8") : undefined);

interface Shown {
  readonly text: string;
  readonly isCut: boolean;
}

/** The end of the first `most` bytes of a UTF-8 text without the start of a character that would be cut in two. */
function wholeEnd(text: Buffer, most: number): number {
  let end = most;
  // A byte that goes on with a character has the bits 10 in front.
  while (end > 0 && ((text[end] as number) & 0xc0) === 0x80) end -= 1;
  return end;
}

/** One value of the attribute `name`, in lower case and without options, cut at the bound of a cell. */
function shownValue(name: string, bytes: Buffer): Shown {
  const known = GUIDS.has(name) ? guidOf(bytes) : SIDS.has(name) ? sidOf(bytes) : undefined;
  if (known !== undefined) return { text: known, isCut: false };
  if (holdsHash(bytes)) return { text: WITHHELD_HASH, isCut: false };
  const most = BOUNDS.cellBytes;
  if (!isText(bytes)) {
    // Three bytes are four characters of base64.
    const room = (most / 4) * 3;
    return { text: bytes.toString("base64", 0, room), isCut: bytes.length > room };
  }
  const isCut = bytes.length > most;
  const text = bytes.toString("utf8", 0, isCut ? wholeEnd(bytes, most) : bytes.length);
  return { text, isCut };
}

/** What a value takes in a list beside its own bytes: its quotation marks and a comma. */
const LIST_BYTES = 3;

export interface Cell {
  /** One value as a text, several as a list, and undefined for none. */
  readonly value: string | readonly string[] | undefined;
  /** Whether a value, or a part of one, is not shown. */
  readonly isCut: boolean;
}

/** The values of an attribute as one cell, which holds whole values as far as they fit, and of the first one a part. */
export function cellOf(attribute: string, values: readonly Buffer[]): Cell {
  const name = attribute.toLowerCase();
  const shown: string[] = [];
  let left = BOUNDS.cellBytes;
  let isCut = false;
  for (const bytes of values) {
    const next = shownValue(name, bytes);
    const size = Buffer.byteLength(next.text) + LIST_BYTES;
    if (shown.length > 0 && (next.isCut || size > left)) {
      isCut = true;
      break;
    }
    shown.push(next.text);
    left -= size;
    isCut ||= next.isCut;
  }
  return { value: values.length > 1 ? shown : shown[0], isCut };
}

// ---------- times ----------

/** Whether a second column beside `attribute` shows its instant. */
export function isTime(attribute: string): boolean {
  const name = attribute.toLowerCase();
  return WRITTEN_TIMES.has(name) || COUNTED_TIMES.has(name);
}

const WRITTEN =
  /^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})(?:([0-9]{2})([0-9]{2})?)?(?:[.,]([0-9]{1,18}))?(?:Z|([+-])([0-9]{2})([0-9]{2})?)$/;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function writtenTime(text: string): string | undefined {
  const parts = WRITTEN.exec(text);
  if (parts === null) return undefined;
  const at = (place: number): number => Number(parts[place] ?? 0);
  const [year, month, day, hour, minute, second] = [at(1), at(2), at(3), at(4), at(5), at(6)];
  // Year 0 is how a password policy writes an account that stays locked.
  if (year === 0 || hour > 23 || minute > 59 || second > 60) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  // A fraction is of the last unit that is written.
  const unit = parts[6] !== undefined ? 1_000 : parts[5] !== undefined ? MINUTE : HOUR;
  const fraction = parts[7] === undefined ? 0 : Math.floor(Number(`0.${parts[7]}`) * unit);
  const offset = (parts[8] === "-" ? -1 : 1) * (at(9) * HOUR + at(10) * MINUTE);
  const ms = date.getTime() + hour * HOUR + minute * MINUTE + second * 1_000 + fraction - offset;
  return new Date(ms).toISOString();
}

const NEVER: ReadonlySet<string> = new Set(["accountexpires", "msds-userpasswordexpirytimecomputed"]);
const LAST_COUNT = "9223372036854775807";
const COUNTS_PER_MS = BigInt(10_000);
/** From 1601 to 1970. */
const EPOCH_MS = BigInt("11644473600000");
/** The last millisecond a date holds. */
const LAST_MS = BigInt("8640000000000000");

function countedTime(name: string, text: string): string | undefined {
  if (!/^[0-9]{1,19}$/.test(text)) return undefined;
  if (NEVER.has(name) && text === LAST_COUNT) return "never";
  if (text === "0") return name === "accountexpires" ? "never" : undefined;
  const ms = BigInt(text) / COUNTS_PER_MS - EPOCH_MS;
  return ms > LAST_MS ? undefined : new Date(Number(ms)).toISOString();
}

/** The instant the value of `attribute` states, `never`, or undefined where it states none. */
export function timeOf(attribute: string, values: readonly Buffer[]): string | undefined {
  const [only, ...others] = values;
  const text = only === undefined || others.length > 0 ? undefined : textOf(only);
  if (text === undefined) return undefined;
  const name = attribute.toLowerCase();
  return COUNTED_TIMES.has(name) ? countedTime(name, text) : writtenTime(text);
}
