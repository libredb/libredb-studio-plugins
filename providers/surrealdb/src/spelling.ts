/**
 * Typed values as SurrealQL writes them: the ones a cell shows as text, and every one inside the key of a record id or
 * at the end of a range. What is written here can be pasted into a statement and reads back as the same value.
 */
import { brokenOff, SurrealdbError } from "./errors";
import { TOO_DEEP } from "./wire-parts";
import type {
  WireBound,
  WireGeometry,
  WireKey,
  WireObject,
  WireRange,
  WireRecordId,
  WireSeconds,
  WireUuid,
  WireValue,
} from "./wire-value";
import { isWord } from "./words";

/** How deep a value may nest. */
const MAX_DEPTH = 100;

/** The depth one level further in. */
export function deeper(depth: number): number {
  if (depth >= MAX_DEPTH) throw new SurrealdbError("query", TOO_DEEP);
  return depth + 1;
}

/** The failure for a value of a kind no version this package was tested with sends. */
export function unknownKind(kind: string | undefined): SurrealdbError {
  // The name is one of the package's own descriptor, or none.
  const named = kind === undefined ? "a kind" : `the kind ${kind}`;
  return new SurrealdbError("query", `The answer holds a value of ${named} this package does not know.`);
}

const BARE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ESCAPES: Readonly<Record<string, string>> = { "\n": "\\n", "\r": "\\r", "\t": "\\t", "\0": "\\0" };

function escaped(text: string, quote: "'" | "`"): string {
  const inside = text.replace(/[\\'`\n\r\t\0]/g, (each) =>
    each === quote || each === "\\" ? `\\${each}` : (ESCAPES[each] ?? each),
  );
  return `${quote}${inside}${quote}`;
}

/** A name or the text key of a record, bare where the server reads it bare as the same. */
export function spellName(name: string): string {
  return BARE.test(name) && !isWord(name.toUpperCase()) ? name : escaped(name, "`");
}

const DAY = 86_400;
const UNITS: readonly (readonly [string, number])[] = [
  ["y", 365 * DAY],
  ["w", 7 * DAY],
  ["d", DAY],
  ["h", 3_600],
  ["m", 60],
  ["s", 1],
];
const FRACTIONS: readonly (readonly [string, number])[] = [
  ["ms", 1_000_000],
  ["\u00b5s", 1_000],
  ["ns", 1],
];

/** The fraction of a second of a value, which counts forward from its seconds. */
function nanosOf({ nanos = 0 }: WireSeconds): number {
  if (nanos > 999_999_999) throw brokenOff();
  return nanos;
}

const ZERO = BigInt(0);
const NANOS = BigInt(1_000_000_000);
const MICROS = BigInt(1_000_000);

export function spellDuration(duration: WireSeconds): string {
  let seconds = BigInt(duration.seconds ?? "0");
  let nanos = nanosOf(duration);
  const sign = seconds < ZERO ? "-" : "";
  if (seconds < ZERO) {
    seconds = -seconds;
    if (nanos > 0) {
      seconds -= BigInt(1);
      nanos = 1_000_000_000 - nanos;
    }
  }
  let written = "";
  for (const [unit, size] of UNITS) {
    const count = seconds / BigInt(size);
    if (count > ZERO) written += `${count}${unit}`;
    seconds %= BigInt(size);
  }
  for (const [unit, size] of FRACTIONS) {
    const count = Math.floor(nanos / size);
    if (count > 0) written += `${count}${unit}`;
    nanos %= size;
  }
  return written === "" ? "0ns" : `${sign}${written}`;
}

const pad = (part: number, length = 2): string => String(part).padStart(length, "0");

/** The days from 1970-01-01 to the first of March of the year 0, and those of 400, 100, 4 and one year. */
const TO_MARCH_0 = 719_468;
const ERA = 146_097;

/** The calendar day `days` after 1970-01-01, over the whole range the server has, which is wider than a Date's. */
function spellDay(days: number): string {
  const shifted = days + TO_MARCH_0;
  const era = Math.floor(shifted / ERA);
  const day = shifted - era * ERA;
  const yearOfEra = Math.floor(
    (day - Math.floor(day / 1_460) + Math.floor(day / 36_524) - Math.floor(day / 146_096)) / 365,
  );
  const dayOfYear = day - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthFromMarch = Math.floor((5 * dayOfYear + 2) / 153);
  const month = monthFromMarch < 10 ? monthFromMarch + 3 : monthFromMarch - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  const written = `${pad(Math.abs(year), 4)}-${pad(month)}-${pad(dayOfYear - Math.floor((153 * monthFromMarch + 2) / 5) + 1)}`;
  if (year < 0) return `-${written}`;
  return year > 9_999 ? `+${written}` : written;
}

/** The first and the last day of the server's calendar, which stand for the two ends of time. */
const FIRST_DAY = -96_465_292;
const LAST_DAY = 95_026_236;

export function spellDate(days = 0): string {
  if (days < FIRST_DAY || days > LAST_DAY) throw brokenOff();
  if (days === FIRST_DAY) return "-infinity";
  return days === LAST_DAY ? "infinity" : spellDay(days);
}

const fraction = (nanos: number): string => (nanos === 0 ? "" : `.${pad(nanos, 9).replace(/0+$/, "")}`);

function spellClock(seconds: number, nanos: number): string {
  return `${pad(Math.floor(seconds / 3_600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}${fraction(nanos)}`;
}

/** A moment of the calendar, with as many digits of a second as it has. */
export function spellMoment(moment: WireSeconds): string {
  const seconds = Number(moment.seconds ?? "0");
  const days = Math.floor(seconds / DAY);
  if (!Number.isSafeInteger(seconds) || days < FIRST_DAY || days > LAST_DAY) throw brokenOff();
  return `${spellDay(days)}T${spellClock(seconds - days * DAY, nanosOf(moment))}`;
}

export const spellDatetime = (moment: WireSeconds): string => `${spellMoment(moment)}Z`;

export function spellTime(nanos = "0"): string {
  const all = BigInt(nanos);
  if (all > BigInt(DAY) * NANOS) throw brokenOff();
  return spellClock(Number(all / NANOS), Number(all % NANOS));
}

/** An interval in ISO 8601, each part with its own sign. */
export function spellInterval({ months = 0, days = 0, micros = "0" }: NonNullable<WireValue["interval"]>): string {
  const all = BigInt(micros);
  const size = all < ZERO ? -all : all;
  const rest = fraction(Number(size % MICROS) * 1_000);
  const day = `${months === 0 ? "" : `${months}M`}${days === 0 ? "" : `${days}D`}`;
  const clock = all === ZERO ? "" : `T${all < ZERO ? "-" : ""}${size / MICROS}${rest}S`;
  return day === "" && clock === "" ? "PT0S" : `P${day}${clock}`;
}

export function spellUuid({ bytes }: WireUuid): string {
  if (bytes?.length !== 16) throw brokenOff();
  const hex = Buffer.from(bytes).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function spellFile({ bucket = "", key = "" }: NonNullable<WireValue["file"]>): string {
  return `f"${`${bucket}:${key}`.replace(/[\\"]/g, "\\$&")}"`;
}

export const spellRegex = (regex: string): string => `/${regex.replace(/(\\[^])|\//g, (_, kept) => kept ?? "\\/")}/`;

function spellFloat(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return `${Object.is(value, -0) ? "-0" : value}f`;
}

function spellBound<Of>(bound: WireBound<Of> | undefined, spell: (value: Of) => string): readonly [string, boolean] {
  if (bound?.bound === "unbounded") return ["", false];
  const value = bound?.bound === "inclusive" ? bound.inclusive : bound?.exclusive;
  if (value === undefined) throw brokenOff();
  return [spell(value), bound?.bound === "inclusive"];
}

function spellEnds<Of>({ start, end }: WireRange<Of>, spell: (value: Of) => string): string {
  const [from, holdsFrom] = spellBound(start, spell);
  const [to, holdsTo] = spellBound(end, spell);
  return `${from}${from === "" || holdsFrom ? "" : ">"}..${holdsTo ? "=" : ""}${to}`;
}

export function spellRange(range: WireRange<WireValue>, depth = 0): string {
  const within = deeper(depth);
  return spellEnds(range, (value) => spellValue(value, within));
}

function spellObject({ items = [] }: WireObject, depth: number): string {
  if (items.length === 0) return "{  }";
  const members = items.map(({ key = "", value }) => {
    if (value === undefined) throw brokenOff();
    return `${BARE.test(key) ? key : escaped(key, "'")}: ${spellValue(value, depth)}`;
  });
  return `{ ${members.join(", ")} }`;
}

const spellList = (values: readonly WireValue[] = [], depth: number): string =>
  `[${values.map((value) => spellValue(value, depth)).join(", ")}]`;

function spellKey(key: WireKey | undefined, depth: number): string {
  const within = deeper(depth);
  switch (key?.id) {
    case "int64":
      return key.int64 ?? "0";
    case "string":
      return spellName(key.string ?? "");
    case "uuid":
      return `u'${spellUuid(key.uuid ?? {})}'`;
    case "array":
      return spellList(key.array?.values, within);
    case "object":
      return spellObject(key.object ?? {}, within);
    case "range":
      return spellEnds(key.range ?? {}, (end) => spellKey(end, within));
    case "float64":
      return spellFloat(key.float64 ?? 0);
    case "decimal":
      return `${key.decimal?.value ?? "0"}dec`;
    default:
      throw unknownKind(key?.id);
  }
}

export function spellRecordId({ table = "", id }: WireRecordId, depth = 0): string {
  return `${spellName(table)}:${spellKey(id, depth)}`;
}

/** A geometry as GeoJSON, which is also how SurrealQL writes one. */
export function geoJson(geometry: WireGeometry | undefined, depth = 0): object {
  const within = deeper(depth);
  const point = ({ x = 0, y = 0 }: { readonly x?: number; readonly y?: number }) => [x, y];
  const line = (each: WireGeometry["line"]) => (each?.points ?? []).map(point);
  const polygon = (each: WireGeometry["polygon"]) => [line(each?.exterior), ...(each?.interiors ?? []).map(line)];
  switch (geometry?.geometry) {
    case "point":
      return { type: "Point", coordinates: point(geometry.point ?? {}) };
    case "line":
      return { type: "LineString", coordinates: line(geometry.line) };
    case "polygon":
      return { type: "Polygon", coordinates: polygon(geometry.polygon) };
    case "multi_point":
      return { type: "MultiPoint", coordinates: line(geometry.multi_point) };
    case "multi_line":
      return { type: "MultiLineString", coordinates: (geometry.multi_line?.lines ?? []).map(line) };
    case "multi_polygon":
      return { type: "MultiPolygon", coordinates: (geometry.multi_polygon?.polygons ?? []).map(polygon) };
    case "collection":
      return {
        type: "GeometryCollection",
        geometries: (geometry.collection?.geometries ?? []).map((each) => geoJson(each, within)),
      };
    default:
      throw unknownKind(geometry?.geometry);
  }
}

/** GeoJSON as SurrealQL's own object: its texts are of this package and its numbers finite. */
const spellGeometry = (geometry: WireGeometry | undefined, depth: number): string =>
  JSON.stringify(geoJson(geometry, depth))
    .replaceAll('"type"', "type")
    .replaceAll('"coordinates"', "coordinates")
    .replaceAll('"geometries"', "geometries");

/** A value inside another one's text, as SurrealQL writes it. */
function spellValue(value: WireValue, depth: number): string {
  const within = deeper(depth);
  switch (value.value) {
    case "none":
      return "NONE";
    case "null":
      return "NULL";
    case "bool":
      return value.bool === true ? "true" : "false";
    case "string":
      return escaped(value.string ?? "", "'");
    case "int64":
      return value.int64 ?? "0";
    case "u64":
      return value.u64 ?? "0";
    case "i8":
    case "u8":
    case "i16":
    case "u16":
    case "i32":
    case "u32":
      return String(value[value.value] ?? 0);
    case "f16":
    case "f32":
    case "float64":
      return spellFloat(value[value.value] ?? 0);
    case "decimal":
      return `${value.decimal?.value ?? "0"}dec`;
    case "bigdecimal":
      return `<bigdecimal>'${value.bigdecimal?.value ?? "0"}'`;
    case "datetime":
      return `d'${spellDatetime(value.datetime ?? {})}'`;
    case "timestamp":
      return `<timestamp>'${spellMoment(value.timestamp ?? {})}'`;
    case "date":
      return `<date>'${spellDate(value.date?.days)}'`;
    case "time":
      return `<time>'${spellTime(value.time?.nanos)}'`;
    case "interval":
      return `<interval>'${spellInterval(value.interval ?? {})}'`;
    case "duration":
      return spellDuration(value.duration ?? {});
    case "uuid":
      return `u'${spellUuid(value.uuid ?? {})}'`;
    case "bytes":
      return `b"${Buffer.from(value.bytes ?? [])
        .toString("hex")
        .toUpperCase()}"`;
    case "record_id":
      return spellRecordId(value.record_id ?? {}, within);
    case "string_record_id":
      return `r${escaped(value.string_record_id ?? "", "'")}`;
    case "table":
      return `<table>${escaped(value.table ?? "", "'")}`;
    case "geometry":
      return spellGeometry(value.geometry, within);
    case "array":
      return spellList(value.array?.values, within);
    case "set":
      return `<set>${spellList(value.set?.values, within)}`;
    case "object":
      return spellObject(value.object ?? {}, within);
    case "range":
      return spellRange(value.range ?? {}, within);
    case "regex":
      return spellRegex(value.regex ?? "");
    case "file":
      return spellFile(value.file ?? {});
    default:
      throw unknownKind(value.value);
  }
}
