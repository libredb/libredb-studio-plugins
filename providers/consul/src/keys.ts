/**
 * What a name may be before it is sent. A transaction takes a key exactly as it is written, so a key is held to a size
 * alone. A prefix whose names are listed is a part of an address, and a name with an empty part, `.` or `..` in it is
 * not the same name there, so such a prefix is refused.
 */
import { exceedsUtf8Bytes } from "@libredb/provider-sdk/console";

/** The most bytes of a name the user writes. Consul has no such bound; it is the package's own. */
const MAX_KEY = 4_096;
const MAX_NAME = 1_024;
const CONTROL = /\p{Cc}/u;
const EDGE_SPACE = /^\s|\s$/u;

/** The character Consul writes in the place of bytes that are no text. A name with it may stand for another one. */
const REPLACED = "\ufffd";

/** Whether a listed name may have lost bytes of the key it stands for. */
export const mayBeReplaced = (name: string): boolean => name.includes(REPLACED);

/** Why `key` is none that can be sent, or undefined. */
export function keyRefusal(key: string): string | undefined {
  if (key === "" || !key.isWellFormed() || exceedsUtf8Bytes(key, MAX_KEY)) {
    return "A key has 1 to 4,096 bytes of text in Studio.";
  }
  return undefined;
}

/** Whether `name` stays the same name as a part of an address, and is one every version of Consul takes. */
function isPlain(name: string): boolean {
  if (CONTROL.test(name) || EDGE_SPACE.test(name)) return false;
  const parts = name.split("/");
  return parts.every((part, at) => part !== "." && part !== ".." && (part !== "" || at === parts.length - 1));
}

const ODD =
  "a name that begins with /, has an empty part, . or .. as a part, a control character, or a space at an end.";

/** Why the names under `prefix` cannot be listed, or undefined. An empty prefix is every name. */
export function prefixRefusal(prefix: string): string | undefined {
  if (prefix === "") return undefined;
  return keyRefusal(prefix) ?? (isPlain(prefix) ? undefined : `Studio does not list ${ODD}`);
}

/** Why no key is written under the name `key`, or undefined. */
export function writtenKeyRefusal(key: string): string | undefined {
  return keyRefusal(key) ?? (isPlain(key) ? undefined : `Studio does not write ${ODD}`);
}

/** Why a service or a node of this name cannot be asked for, or undefined. */
export function nameRefusal(name: string): string | undefined {
  const wrong =
    name === "" ||
    name === "." ||
    name === ".." ||
    CONTROL.test(name) ||
    !name.isWellFormed() ||
    exceedsUtf8Bytes(name, MAX_NAME);
  return wrong ? "This name cannot be asked for." : undefined;
}

/** The place of a code unit in the order of the characters: a half of a pair stands behind every single unit. */
const placed = (unit: number): number => (unit < 0xd800 ? unit : unit >= 0xe000 ? unit - 0x800 : unit + 0x2000);

/**
 * The order of two names by their UTF-8 bytes, which is Consul's. JavaScript orders by code units, which puts a
 * character of two units before some of one.
 */
export function compareNames(left: string, right: string): number {
  const shared = Math.min(left.length, right.length);
  for (let at = 0; at < shared; at += 1) {
    const [one, other] = [left.charCodeAt(at), right.charCodeAt(at)];
    if (one !== other) return placed(one) - placed(other);
  }
  return left.length - right.length;
}
