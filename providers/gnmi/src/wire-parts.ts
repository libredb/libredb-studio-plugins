/**
 * The count of an encoded answer's fields and messages, made before the decoder sees it.
 *
 * The count is worth what it shares with the decoder: a byte the two read differently hides from the one what the
 * other builds. protobufjs 7.6.6 reads a known field by its type whatever wire type its tag states, drops the bits of
 * a tag or a length past 32, and skips a group. So the walk knows every field of the descriptor, and what no gNMI
 * encoder writes is refused here: another wire type for a known field, a group, and a tag, a length or a 32-bit number
 * that is longer than one is. Bytes that end early are the decoder's to refuse.
 */
import type { Budget } from "./budget";
import { MalformedAnswer } from "./values";

interface Field {
  readonly wire: number;
  /** A number the decoder reads as 32 bits. */
  readonly narrow?: boolean;
  /** Numbers that may also come packed into one field, a byte or more each. */
  readonly packs?: boolean;
  readonly inner?: WireShape;
}

/** A message's fields by their number. */
export type WireShape = ReadonlyMap<number, Field>;

/** What this module reads of a protobufjs JSON descriptor. */
interface Described {
  readonly nested?: Readonly<Record<string, Described>>;
  readonly fields?: Readonly<
    Record<string, { readonly type: string; readonly id: number; readonly rule?: string; readonly keyType?: string }>
  >;
  readonly values?: object;
}

const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const FIXED32 = 5;

const SCALARS: Readonly<Record<string, Field>> = {
  bool: { wire: VARINT, narrow: true },
  uint32: { wire: VARINT, narrow: true },
  int64: { wire: VARINT },
  uint64: { wire: VARINT },
  double: { wire: FIXED64 },
  float: { wire: FIXED32 },
  string: { wire: LENGTH },
  bytes: { wire: LENGTH },
};

/** The shape of the message `name` of the package `scope`, both of `root`. */
export function wireShape(root: object, scope: string, name: string): WireShape {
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
  const shapeOf = ({ scope: from, type: message }: ReturnType<typeof typeNamed>): WireShape => {
    const known = shapes.get(message);
    if (known !== undefined) return known;
    const shape = new Map<number, Field>();
    // Before its fields are read, since a leaf-list's value holds values again.
    shapes.set(message, shape);
    for (const { type, id, rule, keyType } of Object.values(message.fields ?? {})) {
      const scalar = SCALARS[type];
      const described = scalar === undefined ? typeNamed(type, from) : undefined;
      const number = described?.type.values === undefined ? scalar : SCALARS["uint32"];
      if (keyType !== undefined) {
        const pair = [keyType, type].map((half, index) => [index + 1, SCALARS[half] as Field] as const);
        shape.set(id, { wire: LENGTH, inner: new Map(pair) });
      } else if (number === undefined) {
        shape.set(id, { wire: LENGTH, inner: shapeOf(described as ReturnType<typeof typeNamed>) });
      } else shape.set(id, { ...number, packs: rule === "repeated" && number.wire !== LENGTH });
    }
    return shape;
  };
  return shapeOf(typeNamed(name, `${scope}.`));
}

function malformed(problem: string): MalformedAnswer {
  return new MalformedAnswer(`it holds ${problem}, which no message of gNMI has`);
}

/** Spends a part for every field of `bytes`, and refuses what the decoder would read in another way. */
export function countParts(bytes: Uint8Array, shape: WireShape, budget: Budget): void {
  // Messages still to walk, each a range of the bytes; a stack and not a recursion, since a target picks the depth.
  const open: { at: number; end: number; shape: WireShape }[] = [{ at: 0, end: bytes.length, shape }];
  for (let message = open.pop(); message !== undefined; message = open.pop()) {
    let { at } = message;
    const { end } = message;
    const varint = (most: 5 | 10): number => {
      let value = 0;
      for (let read = 0, scale = 1; at < end; scale *= 128) {
        const byte = bytes[at++] as number;
        value += (byte & 127) * scale;
        if (byte < 128) break;
        if (++read === most) throw malformed("a number longer than its type");
      }
      if (most === 5 && value > 0xffff_ffff) throw malformed("a number longer than its type");
      return value;
    };
    while (at < end) {
      budget.spend(1);
      const tag = varint(5);
      const wire = tag % 8;
      const field = message.shape.get(Math.floor(tag / 8));
      const packed = wire === LENGTH && field?.packs === true;
      if (field !== undefined && field.wire !== wire && !packed) throw malformed("a field of another type");
      if (wire === VARINT) varint(field?.narrow === true ? 5 : 10);
      else if (wire === FIXED64) at += 8;
      else if (wire === FIXED32) at += 4;
      else if (wire === LENGTH) {
        const length = varint(5);
        if (packed) budget.spend(length);
        else if (field?.inner !== undefined) open.push({ at, end: Math.min(at + length, end), shape: field.inner });
        at += length;
      } else throw malformed("a group");
    }
  }
}
