/** The beginning of a blob as a text, or as the hex of its first bytes where it is none. */
import type { ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import type { Answer } from "./answer";
import type { Send } from "./client";
import { statedBy } from "./content";
import { AzureError, isRefusal } from "./errors";
import type { BlobAddress } from "./names";
import { shownSentence } from "./shown";

const PREVIEW_BYTES = 65_536;
const HEX_BYTES = 256;
const HEX_ROW = 16;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LONGEST_ENCODING = 32;

const PART = { id: "preview", label: "Preview" } as const;

/** The text of `bytes`, which may end inside a character where `cut`; undefined where they are none that can be read. */
function textOf(bytes: Buffer, cut: boolean): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: cut });
    return CONTROL.test(text) || text.trim() === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Lines of 16 bytes: the place of the first, each byte, and the signs of those that are one. */
export function hexLines(bytes: Uint8Array): string {
  const lines: string[] = [];
  for (let at = 0; at < bytes.length; at += HEX_ROW) {
    const row = Array.from(bytes.subarray(at, at + HEX_ROW));
    const hex = row.map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
    const signs = row.map((byte) => (byte > 0x1f && byte < 0x7f ? String.fromCharCode(byte) : ".")).join("");
    lines.push(`${at.toString(16).padStart(8, "0")}  ${hex.padEnd(HEX_ROW * 3)} ${signs}`);
  }
  return lines.join("\n");
}

/** The preview of the blob `head` is the HEAD of. */
export async function previewOf(send: Send, address: BlobAddress, head: Answer): Promise<ObjectSourcePart> {
  const { size, etag, closed } = statedBy(head);
  if (closed !== undefined) return { ...PART, unavailable: closed };
  if (size === undefined || etag === undefined) {
    return { ...PART, unavailable: "The server names no size or no state of this blob, so nothing of it was read." };
  }
  // A range of an empty blob is refused.
  if (size === 0) return { ...PART, unavailable: "The blob is empty.", statement: true };
  let bytes: Buffer;
  try {
    ({ bytes } = await send({ row: "bytes", ...address, from: 0, to: Math.min(size, PREVIEW_BYTES) - 1, etag }));
  } catch (error) {
    if (isRefusal(error) && (error.kind === "permission" || error.kind === "query")) {
      return { ...PART, unavailable: error.message };
    }
    throw error;
  }
  if (bytes.length === 0) throw new AzureError("query", "The server answered no byte of this blob.");
  const encoding = head.headers.get("content-encoding") ?? "";
  const stored = encoding === "" ? "" : `, stored as ${shownSentence(encoding.slice(0, LONGEST_ENCODING))}`;
  const text = textOf(bytes, size > bytes.length);
  const shown = text === undefined ? Math.min(bytes.length, HEX_BYTES) : bytes.length;
  return {
    ...PART,
    label: `${PART.label}${text === undefined ? " in hex" : ""}${stored}`,
    text: text ?? hexLines(bytes.subarray(0, HEX_BYTES)),
    language: "plaintext",
    form: "partial",
    origin: text === undefined ? "rendered" : "stored",
    ...(size > shown
      ? { truncated: { limit: shown, reason: `The first ${formatBytes(shown)} of ${formatBytes(size)}.` } }
      : {}),
  };
}
