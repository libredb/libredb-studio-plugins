/**
 * Bytes as the package shows them. HBase stores rows, names and values as bytes without a type, so nothing is guessed:
 * plain text is shown as it is, and everything else in the double-quoted form of the hbase shell, which the editor
 * reads back to the same bytes (literals.ts).
 */
import { isUtf8 } from "node:buffer";

/** The longest value shown in the quoted form, which takes up to four characters for a byte. */
const MAX_QUOTED = 65_536;
/** A character that is drawn as nothing, or that breaks a line. */
const UNPLAIN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The text `bytes` are, or undefined where they are none that can be shown as it is. */
export function plainText(bytes: Buffer): string | undefined {
  if (!isUtf8(bytes)) return undefined;
  const text = bytes.toString("utf8");
  return UNPLAIN.test(text) ? undefined : text;
}

/** Each byte in the double-quoted form. */
const QUOTED: readonly string[] = Object.freeze(
  Array.from({ length: 256 }, (_, byte) => {
    const character = String.fromCharCode(byte);
    if (character === '"' || character === "\\" || character === "#") return `\\${character}`;
    return byte >= 0x20 && byte < 0x7f ? character : `\\x${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }),
);

/** The double-quoted form of the hbase shell, which holds printable ASCII alone. */
export function quotedForm(bytes: Buffer): string {
  let text = '"';
  for (const byte of bytes) text += QUOTED[byte];
  return `${text}"`;
}

/** A row or a column as it is shown. */
export const shownBytes = (bytes: Buffer): string => plainText(bytes) ?? quotedForm(bytes);

export interface ShownValue {
  readonly text: string;
  readonly form: "text" | "quoted" | "base64";
}

export function shownValue(bytes: Buffer): ShownValue {
  const text = plainText(bytes);
  if (text !== undefined) return { text, form: "text" };
  return bytes.length > MAX_QUOTED
    ? { text: bytes.toString("base64"), form: "base64" }
    : { text: quotedForm(bytes), form: "quoted" };
}

/** How many bytes the character has that begins with `lead`, or 0 where none does. */
function sizeOf(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead < 0xc2) return 0;
  if (lead < 0xe0) return 2;
  if (lead < 0xf0) return 3;
  return lead < 0xf5 ? 4 : 0;
}

/** The longest beginning of `bytes` that is UTF-8 text. */
export function textHead(bytes: Buffer): Buffer {
  if (isUtf8(bytes)) return bytes;
  let at = 0;
  while (at < bytes.length) {
    const size = sizeOf(bytes[at] as number);
    if (size === 0 || at + size > bytes.length || !isUtf8(bytes.subarray(at, at + size))) break;
    at += size;
  }
  return bytes.subarray(0, at);
}

/** The first row behind every row that begins with `prefix`, or undefined where there is none. */
export function behindPrefix(prefix: Buffer): Buffer | undefined {
  let length = prefix.length;
  while (length > 0 && prefix[length - 1] === 0xff) length -= 1;
  if (length === 0) return undefined;
  const behind = Buffer.from(prefix.subarray(0, length));
  behind[length - 1] = (behind[length - 1] as number) + 1;
  return behind;
}
