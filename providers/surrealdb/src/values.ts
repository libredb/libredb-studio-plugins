/**
 * A typed value as a cell: what JavaScript has a value for as that value, and the rest as the text SurrealQL writes
 * it in (spelling.ts). A kind this package does not know is a failure that names it and never an empty cell.
 */
import { brokenOff } from "./errors";
import {
  deeper,
  geoJson,
  spellDate,
  spellDatetime,
  spellDuration,
  spellFile,
  spellInterval,
  spellMoment,
  spellRange,
  spellRecordId,
  spellRegex,
  spellTime,
  spellUuid,
  unknownKind,
} from "./spelling";
import type { WireObject, WireValue } from "./wire-value";

/** What the kinds are called as the type of a column, where that is not the kind's own name. */
const TYPES: Readonly<Record<string, string>> = {
  int64: "int",
  float64: "float",
  table: "table",
  record_id: "record",
  string_record_id: "record",
};

/** The type of a column whose first value is `value`, or nothing where the value says none. */
export function typeOf({ value }: WireValue): string | undefined {
  return value === undefined || value === "none" || value === "null" ? undefined : (TYPES[value] ?? value);
}

function integerOf(digits = "0"): number | bigint {
  const number = Number(digits);
  return Number.isSafeInteger(number) ? number : BigInt(digits);
}

/** The members of an object in their order, those that are NONE left out. */
export function membersOf({ items = [] }: WireObject): (readonly [string, WireValue])[] {
  const members: (readonly [string, WireValue])[] = [];
  for (const { key = "", value } of items) {
    if (value === undefined) throw brokenOff();
    if (value.value !== "none") members.push([key, value]);
  }
  return members;
}

function objectOf(object: WireObject, depth: number): Record<string, unknown> {
  const cell: Record<string, unknown> = {};
  for (const [name, value] of membersOf(object)) {
    const member = cellOf(value, depth);
    if (name !== "__proto__") cell[name] = member;
    // Assigned, this one name would set the object's prototype and be no member.
    else Object.defineProperty(cell, name, { value: member, writable: true, enumerable: true, configurable: true });
  }
  return cell;
}

/** `value` as a cell, `depth` levels inside its row. */
export function cellOf(value: WireValue, depth = 0): unknown {
  switch (value.value) {
    case "none":
    case "null":
      return null;
    case "bool":
      return value.bool ?? false;
    case "string":
      return value.string ?? "";
    case "int64":
      return integerOf(value.int64);
    case "u64":
      return integerOf(value.u64);
    case "i8":
    case "u8":
    case "i16":
    case "u16":
    case "i32":
    case "u32":
    case "f16":
    case "f32":
    case "float64":
      return value[value.value] ?? 0;
    case "decimal":
      return value.decimal?.value ?? "0";
    case "bigdecimal":
      return value.bigdecimal?.value ?? "0";
    case "datetime":
      return spellDatetime(value.datetime ?? {});
    case "timestamp":
      return spellMoment(value.timestamp ?? {});
    case "date":
      return spellDate(value.date?.days);
    case "time":
      return spellTime(value.time?.nanos);
    case "interval":
      return spellInterval(value.interval ?? {});
    case "duration":
      return spellDuration(value.duration ?? {});
    case "uuid":
      return spellUuid(value.uuid ?? {});
    case "bytes":
      return Uint8Array.from(value.bytes ?? []);
    case "record_id":
      return spellRecordId(value.record_id ?? {}, depth);
    case "string_record_id":
      return value.string_record_id ?? "";
    case "table":
      return value.table ?? "";
    case "geometry":
      return geoJson(value.geometry, depth);
    case "array":
    case "set": {
      const within = deeper(depth);
      return (value[value.value]?.values ?? []).map((each) => cellOf(each, within));
    }
    case "object":
      return objectOf(value.object ?? {}, deeper(depth));
    case "range":
      return spellRange(value.range ?? {}, depth);
    case "regex":
      return spellRegex(value.regex ?? "");
    case "file":
      return spellFile(value.file ?? {});
    default:
      throw unknownKind(value.value);
  }
}
