/**
 * Format detection of the S3 preview. Pure. Detection runs from the head and
 * the key before any GET; the first bytes read may confirm or overturn it; Content-Type is a hint only, consulted for
 * an object no extension placed, and never selects Parquet.
 */
import type { S3PreviewFormat } from "./preview";

export type EncodingLayer =
  { readonly kind: "none" } | { readonly kind: "gzip" } | { readonly kind: "other"; readonly coding: string };

const PLAIN_CODING = /^[A-Za-z0-9._+-]{1,40}$/;

/** The stored Content-Encoding as at most one layer the preview decodes. */
export function encodingLayer(contentEncoding: string | undefined): EncodingLayer {
  const raw = contentEncoding?.trim() ?? "";
  const value = raw.toLowerCase();
  if (value === "" || value === "identity") return { kind: "none" };
  if (value === "gzip" || value === "x-gzip") return { kind: "gzip" };
  return { kind: "other", coding: PLAIN_CODING.test(raw) ? raw : "of an unrecognised form" };
}

const EXTENSIONS: ReadonlyMap<string, S3PreviewFormat> = new Map([
  ["parquet", "parquet"],
  ["parq", "parquet"],
  ["pq", "parquet"],
  ["json", "json"],
  ["ndjson", "ndjson"],
  ["jsonl", "ndjson"],
  ["ldjson", "ndjson"],
  ["csv", "csv"],
  ["tsv", "tsv"],
  ["tab", "tsv"],
]);

/** The format the key's last segment names; `.gz` or `.gzip` marks one layer and names the inner format. */
export function extensionOf(key: string): { readonly gzip: boolean; readonly format?: S3PreviewFormat } {
  const segment = key.slice(key.lastIndexOf("/") + 1);
  const dot = segment.lastIndexOf(".");
  if (dot < 0) return { gzip: false };
  const extension = segment.slice(dot + 1).toLowerCase();
  if (extension === "gz" || extension === "gzip")
    return { gzip: true, format: extensionOf(segment.slice(0, dot)).format };
  return { gzip: false, format: EXTENSIONS.get(extension) };
}

/** The Monaco languages a text preview is coloured as, by the key's extension. */
const LANGUAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    yaml: ["yaml", "yml"],
    xml: ["xml", "svg", "xsd", "xsl"],
    html: ["html", "htm"],
    css: ["css"],
    javascript: ["js", "mjs", "cjs"],
    typescript: ["ts", "mts", "cts"],
    shell: ["sh", "bash", "zsh"],
    sql: ["sql"],
    markdown: ["md", "markdown"],
    ini: ["ini", "cfg", "conf", "properties"],
    python: ["py"],
    hcl: ["tf", "tfvars", "hcl"],
    dockerfile: ["dockerfile"],
  }).flatMap(([language, extensions]) => extensions.map((extension) => [extension, language] as const)),
);

/** The language of a key's text, from its last segment, the inner extension under `.gz`; `plaintext` for any other. */
export function textLanguageOf(key: string): string {
  const segment = key.slice(key.lastIndexOf("/") + 1).replace(/\.(?:gz|gzip)$/i, "");
  if (segment.toLowerCase() === "dockerfile") return "dockerfile";
  const dot = segment.lastIndexOf(".");
  return (dot < 0 ? undefined : LANGUAGES.get(segment.slice(dot + 1).toLowerCase())) ?? "plaintext";
}

export type S3ImageType = "PNG" | "JPEG" | "GIF" | "WebP" | "AVIF";

const latin1 = (bytes: Uint8Array, start: number, end: number): string =>
  String.fromCharCode(...bytes.subarray(start, end));

/** Whether the ISO media file box at offset 0 names an AVIF brand, as its major brand or among the compatible ones. */
function isAvif(bytes: Uint8Array): boolean {
  if (latin1(bytes, 4, 8) !== "ftyp") return false;
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  const end = Math.min(size, bytes.length);
  // The major brand, then its minor version, then the compatible brands to the box's end.
  for (let at = 8; at + 4 <= end; at += at === 8 ? 8 : 4) {
    const brand = latin1(bytes, at, at + 4);
    if (brand === "avif" || brand === "avis") return true;
  }
  return false;
}

/** The image type the first bytes say, of the types a browser draws; the key and the Content-Type are not asked. */
export function sniffImage(bytes: Uint8Array): S3ImageType | undefined {
  if (latin1(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return "PNG";
  if (latin1(bytes, 0, 3) === "\xff\xd8\xff") return "JPEG";
  const six = latin1(bytes, 0, 6);
  if (six === "GIF87a" || six === "GIF89a") return "GIF";
  if (latin1(bytes, 0, 4) === "RIFF" && latin1(bytes, 8, 12) === "WEBP") return "WebP";
  return isAvif(bytes) ? "AVIF" : undefined;
}

/** `1f 8b` starts a gzip layer; `PAR1` at offset 0 sends the object down the Parquet path. */
export function sniffMagic(bytes: Uint8Array): "gzip" | "parquet" | undefined {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
  if (bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x52 && bytes[3] === 0x31) return "parquet";
  return undefined;
}

const MEDIA_TYPES: ReadonlyMap<string, "json" | "ndjson" | "csv" | "tsv"> = new Map([
  ["application/json", "json"],
  ["application/x-ndjson", "ndjson"],
  ["application/jsonl", "ndjson"],
  ["application/x-jsonlines", "ndjson"],
  ["text/csv", "csv"],
  ["text/tab-separated-values", "tsv"],
]);

/** The Content-Type hint for printable bytes no extension placed. */
export function contentTypeHint(contentType: string | undefined): "text" | "json" | "ndjson" | "csv" | "tsv" {
  const media = (contentType ?? "").split(";")[0].trim().toLowerCase();
  return MEDIA_TYPES.get(media) ?? "text";
}

/** The JSON validity check: the value is discarded, so nothing is rounded or collapsed. */
export function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
