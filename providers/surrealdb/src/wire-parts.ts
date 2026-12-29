/**
 * The count of an encoded message's fields, made before the decoder sees it.
 *
 * Bytes alone do not bound memory: an empty value takes two bytes on the wire and a few hundred once it is an object.
 * So every field is counted first, and a message past the bound is not built. The count is worth what it shares with
 * the decoder: a byte the two read differently hides from the one what the other builds. protobufjs 7.6.6 reads a known
 * field by its type whatever wire type its tag states, drops the bits of a tag or a length past 32, and skips a group.
 * So the walk knows every field of the descriptor, and what no encoder of the protocol writes is refused here: another
 * wire type for a known field, a group, and a tag, a length or a 32-bit number that is longer than one is. Bytes that
 * end early are the decoder's to refuse.
 */
import { brokenOff, SurrealdbError } from "./errors";

/**
 * The most fields one message may hold. A record of twenty numbers takes about eighty, and a message of the server's
 * own bound, 4 MiB, that is one list of numbers takes two million.
 */
export const MAX_PARTS = 2_500_000;
/**
 * How deep messages may nest: a value inside a list inside the key of a record id is four messages further in, and the
 * values themselves nest a hundred deep at most (values.ts).
 */
export const MAX_MESSAGE_DEPTH = 420;

const TOO_MANY_PARTS = `One message of the answer holds more than ${MAX_PARTS.toLocaleString("en-US")} fields and values, the most this package reads. Select fewer.`;
export const TOO_DEEP = "A value is nested deeper than 100 levels, the most this package reads.";

interface Field {
  readonly wire: number;
  /** The bytes a number of this type may take, beside fewer than five. */
  readonly most: 5 | 10;
  /** A number the decoder reads as 32 bits, and that its encoder writes as 64 where it is below zero. */
  readonly signed?: true;
  readonly inner?: WireShape;
}

/** A message's fields by their number. */
export type WireShape = ReadonlyMap<number, Field>;

/** What this module reads of a protobufjs JSON descriptor. */
interface Described {
  readonly nested?: Readonly<Record<string, Described>>;
  readonly fields?: Readonly<Record<string, { readonly type: string; readonly id: number }>>;
  readonly values?: object;
}

const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const FIXED32 = 5;

const SCALARS: Readonly<Record<string, Field>> = {
  bool: { wire: VARINT, most: 5 },
  uint32: { wire: VARINT, most: 5 },
  sint32: { wire: VARINT, most: 5 },
  int32: { wire: VARINT, most: 10, signed: true },
  int64: { wire: VARINT, most: 10 },
  uint64: { wire: VARINT, most: 10 },
  double: { wire: FIXED64, most: 10 },
  float: { wire: FIXED32, most: 10 },
  string: { wire: LENGTH, most: 10 },
  bytes: { wire: LENGTH, most: 10 },
};

/** The shape of the message `name`, its full name, of `root`. */
export function wireShape(root: object, name: string): WireShape {
  const types = new Map<string, { readonly scope: string; readonly type: Described }>();
  const collect = (at: Described, within: string): void => {
    for (const [member, type] of Object.entries(at.nested ?? {})) {
      types.set(`${within}${member}`, { scope: within, type });
      collect(type, `${within}${member}.`);
    }
  };
  collect(root as Described, "");
  const shapes = new Map<Described, WireShape>();
  // A type is named from the package of the message that holds it, or whole.
  const typeNamed = (named: string, from: string) => {
    const found = types.get(`${from}${named}`) ?? types.get(named);
    if (found === undefined) throw new Error(`The descriptor names a type it does not hold: ${named}.`);
    return found;
  };
  const shapeOf = ({ scope, type: message }: ReturnType<typeof typeNamed>): WireShape => {
    const known = shapes.get(message);
    if (known !== undefined) return known;
    const shape = new Map<number, Field>();
    // Before its fields are read, since a list's value holds values again.
    shapes.set(message, shape);
    for (const { type, id } of Object.values(message.fields ?? {})) {
      const scalar = SCALARS[type];
      if (scalar !== undefined) shape.set(id, scalar);
      else {
        const described = typeNamed(type, scope);
        shape.set(
          id,
          described.type.values === undefined
            ? { wire: LENGTH, most: 10, inner: shapeOf(described) }
            : (SCALARS["int32"] as Field),
        );
      }
    }
    return shape;
  };
  return shapeOf(typeNamed(name, ""));
}

/** Counts every field of `bytes`, and refuses what the decoder would read in another way. */
export function countParts(bytes: Uint8Array, shape: WireShape): number {
  let parts = 0;
  let at = 0;
  let within = { end: bytes.length, shape };
  // The messages around the one being walked; a stack and not a recursion, since a server picks the depth.
  const around: (typeof within)[] = [];
  /** A number of at most `most` bytes, and, where it is `signed`, of no length the decoder would misread. */
  const varint = (most: 5 | 10, signed = false): number => {
    const from = at;
    let value = 0;
    for (let scale = 1; at < within.end; scale *= 128) {
      const byte = bytes[at++] as number;
      value += (byte & 127) * scale;
      if (byte < 128) {
        if (signed && at - from > 5 && at - from !== 10) throw brokenOff();
        break;
      }
      if (at - from === most) throw brokenOff();
    }
    if (most === 5 && value > 0xffff_ffff) throw brokenOff();
    return value;
  };
  for (;;) {
    while (at >= within.end) {
      at = within.end;
      const outer = around.pop();
      if (outer === undefined) return parts;
      within = outer;
    }
    parts += 1;
    if (parts > MAX_PARTS) throw new SurrealdbError("query", TOO_MANY_PARTS);
    const tag = varint(5);
    const wire = tag % 8;
    const field = within.shape.get(Math.floor(tag / 8));
    if (field !== undefined && field.wire !== wire) throw brokenOff();
    if (wire === VARINT) varint(field?.most ?? 10, field?.signed);
    else if (wire === FIXED64) at += 8;
    else if (wire === FIXED32) at += 4;
    else if (wire === LENGTH) {
      const length = varint(5);
      if (field?.inner === undefined) at += length;
      else {
        if (around.length === MAX_MESSAGE_DEPTH) throw new SurrealdbError("query", TOO_DEEP);
        around.push(within);
        within = { end: Math.min(at + length, within.end), shape: field.inner };
      }
    } else throw brokenOff();
  }
}
