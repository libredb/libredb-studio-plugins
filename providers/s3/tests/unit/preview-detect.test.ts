/**
 * Format detection of the S3 preview: Content-Encoding first, then the key's extension (a .gz
 * layer marks the inner extension), then magic bytes, then a Content-Type hint that never selects Parquet.
 */
import { describe, expect, test } from "bun:test";
import {
  contentTypeHint,
  encodingLayer,
  extensionOf,
  parsesAsJson,
  sniffImage,
  sniffMagic,
  textLanguageOf,
} from "../../src/preview-detect";

describe("encodingLayer", () => {
  test("absent, empty and identity are no layer", () => {
    expect(encodingLayer(undefined)).toEqual({ kind: "none" });
    expect(encodingLayer("")).toEqual({ kind: "none" });
    expect(encodingLayer(" Identity ")).toEqual({ kind: "none" });
  });

  test("gzip and x-gzip, trimmed and in any case, are one gzip layer", () => {
    expect(encodingLayer("gzip")).toEqual({ kind: "gzip" });
    expect(encodingLayer(" GZIP ")).toEqual({ kind: "gzip" });
    expect(encodingLayer("x-gzip")).toEqual({ kind: "gzip" });
  });

  test("any other coding is named when it is short and plain, else described", () => {
    expect(encodingLayer("br")).toEqual({ kind: "other", coding: "br" });
    expect(encodingLayer("aws-chunked+v2")).toEqual({ kind: "other", coding: "aws-chunked+v2" });
    expect(encodingLayer("x".repeat(41))).toEqual({ kind: "other", coding: "of an unrecognised form" });
    expect(encodingLayer("gzip, br")).toEqual({ kind: "other", coding: "of an unrecognised form" });
  });
});

describe("extensionOf", () => {
  test("the extension table, case-insensitive, read from the last segment", () => {
    expect(extensionOf("a/b.parquet")).toEqual({ gzip: false, format: "parquet" });
    expect(extensionOf("b.PARQ")).toEqual({ gzip: false, format: "parquet" });
    expect(extensionOf("b.pq")).toEqual({ gzip: false, format: "parquet" });
    expect(extensionOf("b.Json")).toEqual({ gzip: false, format: "json" });
    expect(extensionOf("b.ndjson")).toEqual({ gzip: false, format: "ndjson" });
    expect(extensionOf("b.jsonl")).toEqual({ gzip: false, format: "ndjson" });
    expect(extensionOf("b.ldjson")).toEqual({ gzip: false, format: "ndjson" });
    expect(extensionOf("b.csv")).toEqual({ gzip: false, format: "csv" });
    expect(extensionOf("b.tsv")).toEqual({ gzip: false, format: "tsv" });
    expect(extensionOf("b.tab")).toEqual({ gzip: false, format: "tsv" });
  });

  test("an unknown extension, none, or a dot only in a folder name places nothing", () => {
    expect(extensionOf("b.txt")).toEqual({ gzip: false });
    expect(extensionOf("b")).toEqual({ gzip: false });
    expect(extensionOf("dir.csv/b")).toEqual({ gzip: false });
    expect(extensionOf("b.constructor")).toEqual({ gzip: false });
  });

  test(".gz and .gzip mark one gzip layer and the extension before them is the inner format", () => {
    expect(extensionOf("orders.csv.gz")).toEqual({ gzip: true, format: "csv" });
    expect(extensionOf("rows.ndjson.GZIP")).toEqual({ gzip: true, format: "ndjson" });
    expect(extensionOf("data.gz")).toEqual({ gzip: true });
  });
});

describe("textLanguageOf", () => {
  test.each([
    ["deploy/app.yaml", "yaml"],
    ["deploy/app.YML", "yaml"],
    ["pom.xml", "xml"],
    ["order.xsd", "xml"],
    ["order.xsl", "xml"],
    ["logo.svg", "xml"],
    ["index.html", "html"],
    ["index.htm", "html"],
    ["site.css", "css"],
    ["app.js", "javascript"],
    ["app.mjs", "javascript"],
    ["app.cjs", "javascript"],
    ["app.ts", "typescript"],
    ["app.mts", "typescript"],
    ["app.cts", "typescript"],
    ["run.sh", "shell"],
    ["run.bash", "shell"],
    ["run.zsh", "shell"],
    ["schema.sql", "sql"],
    ["README.md", "markdown"],
    ["notes.markdown", "markdown"],
    ["my.ini", "ini"],
    ["haproxy.cfg", "ini"],
    ["nginx.conf", "ini"],
    ["app.properties", "ini"],
    ["job.py", "python"],
    ["main.tf", "hcl"],
    ["prod.tfvars", "hcl"],
    ["nomad.hcl", "hcl"],
    ["images/Dockerfile", "dockerfile"],
    ["api.dockerfile", "dockerfile"],
    ["deploy/app.yaml.gz", "yaml"],
    ["deploy/app.yaml.GZ", "yaml"],
    ["deploy/app.yaml.gzip", "yaml"],
  ])("%s is %s", (key, language) => {
    expect(textLanguageOf(key)).toBe(language);
  });

  test.each(["b.txt", "b", "dir.yaml/b", "b.constructor", "notes.yaml.bak", ".yaml/", "yaml"])(
    "%s is plain text",
    (key) => {
      expect(textLanguageOf(key)).toBe("plaintext");
    },
  );
});

describe("sniffImage", () => {
  const ascii = (text: string): number[] => [...new TextEncoder().encode(text)];
  const versioned = (major: string, minor: readonly number[], ...compatible: string[]): number[] => {
    const body = [...ascii("ftyp"), ...ascii(major), ...minor, ...compatible.flatMap(ascii)];
    return [0, 0, 0, body.length + 4, ...body];
  };
  const box = (major: string, ...compatible: string[]): number[] => versioned(major, [0, 0, 0, 0], ...compatible);

  test.each([
    ["PNG", [0x89, ...ascii("PNG"), 0x0d, 0x0a, 0x1a, 0x0a, 0]],
    ["JPEG", [0xff, 0xd8, 0xff, 0xe0]],
    ["GIF", [...ascii("GIF87a"), 0xff]],
    ["GIF", [...ascii("GIF89a"), 0xff]],
    ["WebP", [...ascii("RIFF"), 1, 2, 3, 4, ...ascii("WEBPVP8 ")]],
    ["AVIF", box("avif", "mif1")],
    ["AVIF", box("avis")],
    ["AVIF", box("mif1", "miaf", "avif")],
  ] as const)("%s by its first bytes", (type, bytes) => {
    expect(sniffImage(Uint8Array.from(bytes))).toBe(type);
  });

  test.each([
    ["nothing", []],
    ["a signature cut short", [0x89, ...ascii("PNG")]],
    ["the first two of JPEG's three bytes", [0xff, 0xd8, 0x00, 0xe0]],
    ["a minor version that spells the brand", versioned("isom", ascii("avif"), "mp42")],
    ["RIFF that is audio", [...ascii("RIFF"), 1, 2, 3, 4, ...ascii("WAVEfmt ")]],
    ["a video in the same container", box("isom", "mp42")],
    ["HEIC, which a browser does not draw", box("heic", "mif1")],
    ["an avif brand past the box's end", [...box("isom"), ...ascii("avif")]],
    ["a box that declares no size", [0, 0, 0, 0, ...ascii("ftypavif")]],
  ] as const)("%s is no image", (_name, bytes) => {
    expect(sniffImage(Uint8Array.from(bytes))).toBeUndefined();
  });
});

describe("sniffMagic and contentTypeHint", () => {
  test("1f 8b is gzip, PAR1 at offset 0 is Parquet, anything else nothing", () => {
    expect(sniffMagic(Uint8Array.of(0x1f, 0x8b, 0x08))).toBe("gzip");
    expect(sniffMagic(new TextEncoder().encode("PAR1xyz"))).toBe("parquet");
    expect(sniffMagic(new TextEncoder().encode("PAR"))).toBeUndefined();
    expect(sniffMagic(new TextEncoder().encode("id,name"))).toBeUndefined();
  });

  test("Content-Type hints, with parameters and case ignored; never Parquet", () => {
    expect(contentTypeHint("application/json; charset=utf-8")).toBe("json");
    expect(contentTypeHint("application/x-ndjson")).toBe("ndjson");
    expect(contentTypeHint("application/jsonl")).toBe("ndjson");
    expect(contentTypeHint("application/x-jsonlines")).toBe("ndjson");
    expect(contentTypeHint("Text/CSV")).toBe("csv");
    expect(contentTypeHint("text/tab-separated-values")).toBe("tsv");
    expect(contentTypeHint("application/vnd.apache.parquet")).toBe("text");
    expect(contentTypeHint("binary/octet-stream")).toBe("text");
    expect(contentTypeHint(undefined)).toBe("text");
  });

  test("parsesAsJson is a validity check only", () => {
    expect(parsesAsJson('{"a":1}')).toBe(true);
    expect(parsesAsJson("12")).toBe(true);
    expect(parsesAsJson("not json")).toBe(false);
  });
});
