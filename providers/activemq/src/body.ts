/** The body of a message as a cell shows it, with the word for the form it is in. */
import { notBridge } from "./errors";

export interface Body {
  readonly text?: string;
  readonly form: string;
  /** The length of the whole body, where the broker tells it. */
  readonly bytes?: unknown;
}

/** A control sign but tab and line breaks: with one the bytes are no text a person reads. */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/** The bytes of a preview, which both brokers write as numbers from -128 to 127. */
function bytesOf(preview: unknown): Buffer {
  const isByte = (value: unknown) => Number.isInteger(value) && (value as number) >= -128 && (value as number) <= 127;
  if (!Array.isArray(preview) || !preview.every(isByte)) throw notBridge();
  return Buffer.from(Int8Array.from(preview as number[]).buffer);
}

/** The bytes as UTF-8, without the first bytes of a sign that was cut at their end, or undefined where they are none. */
function utf8Of(bytes: Buffer): string | undefined {
  const reader = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    // As a part of a longer text, so a sign that is cut at the end is left out and not an error.
    const text = reader.decode(bytes, { stream: true });
    return CONTROL.test(text) || (text === "" && bytes.length > 0) ? undefined : text;
  } catch {
    return undefined;
  }
}

const hexOf = (bytes: Buffer): string => `0x${bytes.toString("hex")}`;

/** The body of a byte message by its first bytes, and the length of the whole where the broker tells it. */
export function byteBody(preview: unknown, length?: unknown): Body {
  const bytes = bytesOf(preview);
  const text = utf8Of(bytes);
  return {
    ...(text === undefined ? { text: hexOf(bytes), form: "bytes" } : { text, form: "bytes as text" }),
    bytes: length,
  };
}

/** The body of a message the broker answers in the encoding it keeps it in. */
export const encodedBody = (preview: unknown): Body => ({
  text: hexOf(bytesOf(preview)),
  form: "bytes, as the broker holds them",
});
