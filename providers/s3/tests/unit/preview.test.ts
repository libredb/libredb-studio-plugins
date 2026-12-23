/**
 * The S3 object preview: its limits, one name per shared number,
 * previewObject's dispatch and the checks every ranged answer passes before its bytes are used.
 */
import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import * as consoleConstants from "../../src/console/constants";
import {
  S3_CELL_CHARS,
  S3_LIMITER_OPTIONS,
  S3_PARQUET_DECODE_QUEUE,
  S3_PARQUET_DECODE_SLOTS,
  S3_PREVIEW_DEFAULT_ROWS,
  S3_PREVIEW_LIMITS,
  S3_RESULT_MAX_ROWS,
} from "../../src/constants";
import { QueryError } from "../../src/kinds";
import {
  PREVIEW_DEPS,
  PREVIEW_READ_SENTENCES,
  previewObject,
  type S3Preview,
  type S3PreviewRequest,
} from "../../src/preview";
import { previewSentence, previewSourceParts } from "../../src/preview-render";
import { fakeReader, fixture, headOf } from "../helpers/preview-reader";

describe("the preview's limits", () => {
  test("defaultRows, maxRows and cellChars are the single definitions, and the console re-exports the same bindings", () => {
    expect(S3_PREVIEW_LIMITS.defaultRows).toBe(S3_PREVIEW_DEFAULT_ROWS);
    expect(S3_PREVIEW_LIMITS.maxRows).toBe(S3_RESULT_MAX_ROWS);
    expect(S3_PREVIEW_LIMITS.cellChars).toBe(S3_CELL_CHARS);
    expect(consoleConstants.S3_PREVIEW_DEFAULT_ROWS).toBe(S3_PREVIEW_DEFAULT_ROWS);
    expect(consoleConstants.S3_RESULT_MAX_ROWS).toBe(S3_RESULT_MAX_ROWS);
    expect(consoleConstants.S3_CELL_CHARS).toBe(S3_CELL_CHARS);
  });

  test("the object is frozen, so no caller widens a bound for the whole process", () => {
    expect(Object.isFrozen(S3_PREVIEW_LIMITS)).toBe(true);
  });

  test("a text read and a decoded gzip prefix always fit one Source part uncut", () => {
    expect(S3_PREVIEW_LIMITS.textFetchBytes).toBeLessThanOrEqual(SOURCE_CHARACTER_LIMIT);
    expect(S3_PREVIEW_LIMITS.decodedTextBytes).toBeLessThanOrEqual(SOURCE_CHARACTER_LIMIT);
  });

  test("the documented values, with the Parquet caps the decode heap measurement fixed", () => {
    expect({ ...S3_PREVIEW_LIMITS }).toEqual({
      textFetchBytes: 1_000_000,
      gzipFetchBytes: 1_000_000,
      decodedTextBytes: 1_000_000,
      hexBytes: 65_536,
      parquetTailBytes: 65_536,
      parquetFooterMaxBytes: 1_048_576,
      parquetFetchBudget: 8_388_608,
      parquetDecodeBudget: 33_554_432,
      parquetMaxPageValues: 524_288,
      parquetMaxChunkValues: 524_288,
      parquetMaxTotalValues: 524_288,
      parquetMaxLeafColumns: 128,
      parquetMaxSchemaDepth: 64,
      thriftMaxDepth: 32,
      sourceRows: 100,
      defaultRows: 100,
      maxRows: 500,
      cellChars: 65_536,
      summaryCellChars: 256,
      cellMaxDepth: 64,
      outputChars: 4_194_304,
      maxColumns: 1_024,
      csvSniffRecords: 20,
    });
  });

  test("two Parquet decodes run per process, and the queue equals the provider's request bound", () => {
    expect(S3_PARQUET_DECODE_SLOTS).toBe(2);
    expect(S3_PARQUET_DECODE_QUEUE).toBe(S3_LIMITER_OPTIONS.perProvider);
    expect(S3_PARQUET_DECODE_QUEUE).toBe(4);
  });
});

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const gz = (bytes: Uint8Array): Uint8Array => new Uint8Array(gzipSync(bytes));
const shrink = (changes: Partial<typeof S3_PREVIEW_LIMITS>) => ({ ...S3_PREVIEW_LIMITS, ...changes });

async function run(
  object: Uint8Array,
  key: string,
  options: {
    readonly purpose?: "source" | "console";
    readonly request?: S3PreviewRequest;
    readonly head?: Partial<ReturnType<typeof headOf>>;
    readonly limits?: typeof S3_PREVIEW_LIMITS;
    readonly reader?: ReturnType<typeof fakeReader>;
    readonly signal?: AbortSignal;
  } = {},
) {
  const reader = options.reader ?? fakeReader(object);
  const preview = await previewObject({
    head: headOf(object, key, options.head),
    reader,
    request: options.request ?? {},
    purpose: options.purpose ?? "console",
    limits: options.limits,
    signal: options.signal ?? new AbortController().signal,
  });
  return { preview, reader };
}

describe("previewObject: dispatch by format and purpose", () => {
  test("CSV: the Source tab gets the stored text and no rows; the console gets rows", async () => {
    const object = fixture("rows.csv");
    const source = await run(object, "data/rows.csv", { purpose: "source" });
    expect(source.preview).toEqual({
      kind: "text",
      format: "csv",
      text: new TextDecoder().decode(object),
      language: "plaintext",
      origin: "stored",
      shownBytes: object.length,
      objectBytes: object.length,
      cut: false,
      notices: [],
    });
    const grid = await run(object, "data/rows.csv");
    expect(grid.preview.kind === "text" && grid.preview.rows?.rows).toEqual([
      ["1", "alpha", "1.5"],
      ["2", "beta", "3"],
      ["3", "gamma, delta", "4.5"],
    ]);
    expect(source.reader.calls).toEqual([{ range: { kind: "first", length: object.length }, maxBytes: object.length }]);
  });

  test("TSV, NDJSON and a JSON array give rows; a JSON document is re-indented for the Source tab", async () => {
    expect((await run(fixture("rows.tsv"), "rows.tsv")).preview).toMatchObject({
      format: "tsv",
      rows: {
        rows: [
          ["1", "a b"],
          ["2", "c,d"],
        ],
      },
    });
    expect((await run(fixture("rows.ndjson"), "rows.ndjson")).preview).toMatchObject({
      format: "ndjson",
      rows: { columns: [{ name: "id" }, { name: "name" }, { name: "tags" }] },
    });
    expect((await run(fixture("array.json"), "array.json")).preview).toMatchObject({
      format: "json",
      rows: {
        rows: [
          [1, "a"],
          [2, "b"],
        ],
      },
    });
    const doc = await run(fixture("doc.json"), "doc.json", { purpose: "source" });
    expect(doc.preview).toMatchObject({ kind: "text", format: "json", language: "json", origin: "rendered" });
    expect(doc.preview.kind === "text" && doc.preview.text).toBe(
      '{\n  "service": "studio",\n  "ports": [\n    3000,\n    9000\n  ],\n  "nested": {\n    "ok": true\n  }\n}',
    );
  });

  test("no extension: plain text gives line rows; JSON bytes are shown as json; a Content-Type hint places CSV", async () => {
    expect((await run(utf8("hello\nworld\n"), "notes")).preview).toMatchObject({
      format: "text",
      rows: {
        columns: [
          { name: "line", type: "number" },
          { name: "text", type: "text" },
        ],
        rows: [
          [1, "hello"],
          [2, "world"],
        ],
      },
    });
    expect((await run(utf8('{"a":1}'), "data")).preview).toMatchObject({ format: "json", language: "json" });
    expect(
      (await run(utf8("a,b\n1,2\n"), "export", { head: { contentType: "text/csv; charset=utf-8" } })).preview,
    ).toMatchObject({
      format: "csv",
      rows: { rows: [["1", "2"]] },
    });
  });

  test("a text's language is its key's, the inner extension's under gzip; a JSON document stays JSON", async () => {
    const yaml = utf8("replicas: 2\nimage: web\n");
    expect((await run(yaml, "deploy/app.yaml", { purpose: "source" })).preview).toMatchObject({
      format: "text",
      language: "yaml",
      origin: "stored",
    });
    expect((await run(gz(yaml), "deploy/app.yaml.gz", { purpose: "source" })).preview).toMatchObject({
      language: "yaml",
    });
    expect((await run(yaml, "deploy/app.txt", { purpose: "source" })).preview).toMatchObject({
      language: "plaintext",
    });
    expect((await run(utf8('{"a":1}'), "app.yaml", { purpose: "source" })).preview).toMatchObject({
      format: "json",
      language: "json",
    });
    // A row format's text is no document of the key's language, and neither is a format the console asked for.
    expect((await run(yaml, "app.csv", { purpose: "source" })).preview).toMatchObject({ language: "plaintext" });
  });

  test("an image is named with its size, from the same read, on both surfaces and under gzip", async () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);
    for (const purpose of ["source", "console"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- two cases, one after the other.
      const { preview, reader } = await run(png, "logo.png", { purpose });
      expect(preview).toEqual({ kind: "image", type: "PNG", objectBytes: 12, notices: [] });
      expect(reader.calls).toHaveLength(1);
    }
    // The name decides nothing: the bytes do.
    expect((await run(png, "logo.txt")).preview).toMatchObject({ kind: "image", type: "PNG" });
    expect((await run(Uint8Array.of(0xff, 0xfe, 0, 1), "logo.png")).preview).toMatchObject({ kind: "hex" });
    expect((await run(utf8("GIF89a is a signature"), "note.txt")).preview).toMatchObject({ kind: "text" });
    // The size is the stored object's, not that of the bytes decoded from it.
    const stored = gz(png);
    expect((await run(stored, "logo.png.gz")).preview).toMatchObject({
      kind: "image",
      type: "PNG",
      objectBytes: stored.length,
      notices: ["The object is stored gzip-compressed; its type is read from the decoded content."],
    });
  });

  test("a key whose extension names a language is that language's text, whatever Content-Type it was stored with", async () => {
    for (const [content, contentType] of [
      ["kind: Pod\n", "application/json"],
      ["a,b\n1,2\n", "text/csv"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- two cases, one after the other.
      const { preview } = await run(utf8(content), "app.yaml", { purpose: "source", head: { contentType } });
      expect(preview).toMatchObject({ kind: "text", format: "text", text: content, language: "yaml", notices: [] });
    }
    // A format the console asked for still decides.
    expect((await run(utf8("a,b\n1,2\n"), "app.yaml", { request: { format: "csv" } })).preview).toMatchObject({
      format: "csv",
    });
  });

  test("a format the console asked for is not overruled by an image's bytes", async () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    expect((await run(png, "logo.png", { request: { format: "hex" } })).preview).toMatchObject({ kind: "hex" });
    expect((await run(png, "logo.png", { request: { format: "text" } })).preview).toMatchObject({
      kind: "hex",
      notices: ["The object is not UTF-8 text, so it is shown as hex."],
    });
  });

  test("bytes that are not text are a hex dump from the same read; blank text too; --format hex reads hexBytes", async () => {
    const binary = await run(fixture("binary.bin"), "binary.bin");
    expect(binary.preview).toMatchObject({
      kind: "hex",
      objectBytes: 300,
      notices: ["The object is not UTF-8 text, so it is shown as hex."],
    });
    expect(binary.reader.calls).toHaveLength(1);
    expect((await run(utf8("   \n\t"), "blank.txt")).preview).toMatchObject({
      kind: "hex",
      notices: ["The object holds only blank characters, so it is shown as hex."],
    });
    const forced = await run(fixture("rows.csv"), "rows.csv", { request: { format: "hex" } });
    expect(forced.preview).toMatchObject({ kind: "hex", notices: [] });
    expect(forced.reader.calls[0]).toEqual({
      range: { kind: "first", length: fixture("rows.csv").length },
      maxBytes: fixture("rows.csv").length,
    });
  });

  test("Parquet by extension, Parquet by magic bytes, and a .parquet key without PAR1", async () => {
    expect((await run(fixture("fx-zstd.parquet"), "parquet/fx-zstd.parquet")).preview.kind).toBe("parquet");
    const magic = await run(fixture("fx-zstd.parquet"), "parquet/noext");
    expect(magic.preview.kind).toBe("parquet");
    expect(magic.reader.calls.map((call) => call.range.kind)).toEqual(["first", "suffix", "span"]);
    expect((await run(fixture("rows.csv"), "wrong.parquet")).preview).toMatchObject({
      kind: "hex",
      notices: [
        "The object does not end with the Parquet marker PAR1, so it is not a Parquet file; it is shown as hex.",
      ],
    });
  });

  test("a text read shorter than the object is cut with N-CUT first, at a UTF-8 boundary", async () => {
    const object = fixture("utf8-cut.txt");
    const { preview } = await run(object, "utf8-cut.txt", { purpose: "source", limits: shrink({ textFetchBytes: 9 }) });
    expect(preview).toMatchObject({ kind: "text", cut: true, shownBytes: 6, text: "aé€" });
    expect(preview.notices[0]).toBe(`The preview shows the first 6 bytes of ${object.length} bytes.`);
  });

  test("gzip found by its magic bytes, invalid JSON, --format hex under gzip, and a cut first CSV record in the console", async () => {
    const magic = await run(gz(utf8("a,b\n1,2\n")), "export");
    expect(magic.preview).toMatchObject({ kind: "text", format: "text", cut: false });
    expect(magic.preview.notices[0]).toStartWith("The object is gzip-compressed;");
    expect((await run(utf8("{nope"), "bad.json")).preview).toMatchObject({
      kind: "text",
      format: "json",
      language: "plaintext",
      notices: ["The object is not valid JSON, so it is shown as text."],
      rows: { rows: [[1, "{nope"]] },
    });
    expect(
      (await run(gz(utf8("abc")), "a.txt", { head: { contentEncoding: "gzip" }, request: { format: "hex" } })).preview,
    ).toMatchObject({
      kind: "hex",
      objectBytes: 3,
    });
    expect(
      (await run(utf8("a".repeat(40)), "wide.csv", { limits: shrink({ textFetchBytes: 16 }) })).preview,
    ).toMatchObject({
      kind: "text",
      format: "csv",
      cut: true,
      rows: { columns: [{ name: "line" }, { name: "text" }], rows: [[1, "a".repeat(16)]] },
      notices: [
        "The preview shows the first 16 bytes of 40 bytes.",
        "The last record was cut by the 16-byte read, so the object is shown as text.",
      ],
    });
  });

  test("a 0-byte object sends no GET", async () => {
    const { preview, reader } = await run(new Uint8Array(0), "empty.csv");
    expect(preview).toEqual({ kind: "empty", notices: [] });
    expect(reader.calls).toEqual([]);
  });
});

describe("previewObject: every answer is checked before its bytes are used", () => {
  const object = utf8("id,name\n1,a\n");
  const rewrite = (change: (answer: Awaited<ReturnType<ReturnType<typeof fakeReader>["read"]>>) => object) =>
    fakeReader(object, { override: (_call, answer) => ({ ...answer, ...change(answer) }) as never });

  test("in the order of the table: ETag missing, ETag changed, size changed, start moved, bytes short", async () => {
    expect(Object.isFrozen(PREVIEW_READ_SENTENCES)).toBe(true);
    expect({ ...PREVIEW_READ_SENTENCES }).toEqual({
      noEtag:
        "The server sent no ETag with the object's bytes, so the preview cannot tell whether the object changed while it was read.",
      changed: "The object changed while it was previewed; preview it again.",
      range: "The server answered a different byte range from the one asked for, so the preview stopped.",
      short: "The server answered fewer bytes than the range asked for, so the preview stopped.",
    });
    await expect(run(object, "a.csv", { reader: rewrite(() => ({ etag: undefined })) })).rejects.toThrow(
      new QueryError(
        "The server sent no ETag with the object's bytes, so the preview cannot tell whether the object changed while it was read.",
      ),
    );
    await expect(run(object, "a.csv", { reader: rewrite(() => ({ etag: '"other"' })) })).rejects.toThrow(
      "The object changed while it was previewed; preview it again.",
    );
    await expect(run(object, "a.csv", { reader: rewrite((answer) => ({ total: answer.total + 1 })) })).rejects.toThrow(
      "The object changed while it was previewed; preview it again.",
    );
    await expect(run(object, "a.csv", { reader: rewrite(() => ({ start: 1 })) })).rejects.toThrow(
      "The server answered a different byte range from the one asked for, so the preview stopped.",
    );
    await expect(
      run(object, "a.csv", { reader: rewrite((answer) => ({ bytes: answer.bytes.subarray(1) })) }),
    ).rejects.toThrow("The server answered fewer bytes than the range asked for, so the preview stopped.");
  });

  test("a 200 from offset 0 is accepted and already cut to maxBytes; a 200 to a suffix read is refused", async () => {
    const long = utf8(`id\n${"1\n".repeat(100)}`);
    const accepted = await run(long, "a.csv", {
      reader: fakeReader(long, { ignoreRange: true }),
      limits: shrink({ textFetchBytes: 10 }),
    });
    expect(accepted.preview).toMatchObject({ kind: "text", cut: true, shownBytes: 10 });
    const parquet = fixture("fx-zstd.parquet");
    await expect(
      run(new Uint8Array([...parquet, ...new Uint8Array(70_000)]), "f.parquet", {
        reader: fakeReader(new Uint8Array([...parquet, ...new Uint8Array(70_000)]), { ignoreRange: true }),
      }),
    ).rejects.toThrow("The server answered a different byte range from the one asked for, so the preview stopped.");
  });

  test("a weak ETag and a multipart ETag, the same on the HEAD and the GET, pass unchanged", async () => {
    for (const etag of ['W/"5d41402abc4b2a76"', '"d41d8cd98f00b204e9800998ecf8427e-3"']) {
      // oxlint-disable-next-line no-await-in-loop -- each ETag is checked on its own, one after another.
      const { preview } = await run(object, "a.csv", { head: { etag }, reader: fakeReader(object, { etag }) });
      expect(preview.kind).toBe("text");
    }
  });

  test("an object that changes between the two GETs of one Parquet preview is refused", async () => {
    const parquet = fixture("fx-zstd.parquet");
    const reader = fakeReader(parquet, {
      override: (call, answer) => (call === 1 ? { ...answer, etag: '"changed"' } : answer),
    });
    await expect(run(parquet, "f.parquet", { reader })).rejects.toThrow(
      "The object changed while it was previewed; preview it again.",
    );
  });

  test("a signal aborted before the first GET sends nothing and rejects with the abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const reader = fakeReader(object);
    await expect(run(object, "a.csv", { reader, signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(reader.calls).toEqual([]);
  });
});

describe("previewObject: the gzip layer and other encodings", () => {
  const brokenJson =
    "The object's gzip data is damaged or breaks off before its end, so the JSON document is shown as text and not parsed.";
  const longJson = utf8(JSON.stringify(Array.from({ length: 10_000 }, (_, index) => ({ index, name: `n${index}` }))));

  test("gzip under Content-Encoding and under .gz: rows, with N-GZIP first", async () => {
    const csv = fixture("rows.csv");
    const encoded = await run(gz(csv), "data/rows.csv", { head: { contentEncoding: "gzip" } });
    expect(encoded.preview).toMatchObject({ kind: "text", format: "csv", cut: false });
    expect(encoded.preview.notices[0]).toBe(
      `The object is gzip-compressed; the preview shows the first ${csv.length} bytes of its decoded content, from the first ${gz(csv).length} stored bytes.`,
    );
    expect((await run(fixture("rows.ndjson.gz"), "rows.ndjson.gz")).preview).toMatchObject({
      format: "ndjson",
      rows: {
        rows: [
          [1, "a", null],
          [2, "b", null],
          [3, null, '["x"]'],
        ],
      },
    });
  });

  test("a gzip JSON object read whole is parsed; a cut stored prefix gives N-JSON-CUT", async () => {
    expect((await run(gz(fixture("doc.json")), "doc.json.gz")).preview).toMatchObject({
      format: "json",
      language: "json",
    });
    const big = gz(utf8(JSON.stringify(Array.from({ length: 2_000 }, (_, index) => ({ index })))));
    const { preview } = await run(big, "big.json.gz", {
      limits: shrink({ gzipFetchBytes: 512, decodedTextBytes: 1_000 }),
    });
    expect(preview).toMatchObject({ kind: "text", format: "json", language: "plaintext", cut: true });
    expect(preview.notices).toContain(
      "The JSON document is larger than the 1,000 bytes a preview reads, so it is shown as text and not parsed.",
    );
  });

  test("a whole gzip object whose stream is cut is a cut read: CSV is cut, JSON gives N-JSON-BROKEN", async () => {
    const lines = Array.from({ length: 10_000 }, (_, index) => `${index},name ${(index * 7919) % 10_007}`);
    const csv = gz(utf8(`id,name\n${lines.join("\n")}\n`));
    const cutCsv = csv.subarray(0, Math.floor(csv.length * 0.6));
    expect((await run(cutCsv, "rows.csv.gz", { purpose: "source" })).preview).toMatchObject({
      kind: "text",
      format: "csv",
      cut: true,
    });
    const json = gz(longJson);
    const { preview } = await run(json.subarray(0, Math.floor(json.length * 0.6)), "doc.json.gz");
    expect(preview).toMatchObject({ kind: "text", format: "json", language: "plaintext", cut: true });
    expect(preview.notices).toContain(brokenJson);
    expect(preview.notices).not.toContain("The object is not valid JSON, so it is shown as text.");
  });

  test("a whole gzip JSON object whose stream has no end is told so, and no size is named", async () => {
    const small = gz(utf8('{"a":1}'));
    const stored = gz(longJson);
    const damaged = stored.slice();
    damaged.fill(0xff, stored.length >> 1, (stored.length >> 1) + 64);
    const badChecksum = stored.slice();
    badChecksum[stored.length - 8] ^= 0xff;
    const lastMemberCut = new Uint8Array([...gz(utf8("[1,")), ...gz(utf8("2]")).subarray(0, -8)]);
    for (const object of [small.subarray(0, -8), stored.subarray(0, -8), damaged, badChecksum, lastMemberCut]) {
      const { preview } = await run(object, "doc.json.gz");
      expect(preview).toMatchObject({ kind: "text", format: "json", language: "plaintext", cut: true });
      expect(preview.notices).toContain(brokenJson);
      expect(preview.notices.join("\n")).not.toContain("larger than");
    }
  });

  test("a broken gzip JSON object that a limit cuts first keeps N-JSON-CUT", async () => {
    const stored = gz(longJson);
    const { preview } = await run(stored.subarray(0, -8), "doc.json.gz", {
      limits: shrink({ decodedTextBytes: 1_000 }),
    });
    expect(preview.notices).toContain(previewSentence("N-JSON-CUT", { n: 1_000 }));
    expect(preview.notices).not.toContain(brokenJson);
  });

  test("damage before any limit is told so in an object larger than the read too", async () => {
    const digits = Buffer.from(binary(250_000)).toString("hex");
    const lines = Array.from(
      { length: 100 },
      (_, index) => `{"v":"${digits.slice(index * 5_000, (index + 1) * 5_000)}"}`,
    );
    // Two members, the second with a header no decoder takes, so the damage is met at the same byte everywhere.
    const first = gz(utf8(lines.join("\n")));
    const second = first.slice();
    second[2] = 9;
    const stored = new Uint8Array([...first, ...second]);
    const limits = shrink({ gzipFetchBytes: first.length + 1_000 });
    const opening = "The object's gzip data is damaged or breaks off before its end, so the";
    for (const [key, told] of [
      ["doc.json.gz", brokenJson],
      ["rows.csv.gz", `${opening} last record may be incomplete and is not shown.`],
      ["rows.ndjson.gz", `${opening} last line may be incomplete and is not shown.`],
    ] as const) {
      const { preview } = await run(stored, key, { limits });
      expect(preview).toMatchObject({ kind: "text", cut: true });
      expect(preview.notices).toContain(told);
      expect(preview.notices.join("\n")).not.toMatch(/larger than|-byte read/);
    }
  });

  test("a sound gzip JSON object larger than the stored bytes read is not told as damaged", async () => {
    const { preview } = await run(gz(longJson), "doc.json.gz", { limits: shrink({ gzipFetchBytes: 10_000 }) });
    expect(preview).toMatchObject({ kind: "text", format: "json", language: "plaintext", cut: true });
    expect(preview.notices).toContain(previewSentence("N-JSON-CUT", { n: S3_PREVIEW_LIMITS.decodedTextBytes }));
    expect(preview.notices).not.toContain(brokenJson);
  });

  test("a gzip JSON object of exactly the decode limit is whole, and one byte more is cut", async () => {
    const at = await run(gz(longJson), "doc.json.gz", { limits: shrink({ decodedTextBytes: longJson.length }) });
    expect(at.preview.kind === "text" && [at.preview.language, at.preview.cut]).toEqual(["json", false]);
    const past = await run(gz(longJson), "doc.json.gz", { limits: shrink({ decodedTextBytes: longJson.length - 1 }) });
    expect(past.preview.kind === "text" && [past.preview.language, past.preview.cut]).toEqual(["plaintext", true]);
    expect(past.preview.notices).toContain(previewSentence("N-JSON-CUT", { n: longJson.length - 1 }));
  });

  test("gzip data that leaves nothing decoded to show is shown as stored bytes and told as broken, not as no gzip", async () => {
    const small = gz(utf8('{"a":1}'));
    const damaged = gz(longJson.subarray(0, 60_000));
    damaged.fill(0xff, 2_000, 2_064);
    const badChecksum = (length: number): Uint8Array => {
      const stored = gz(longJson.subarray(0, length));
      stored[stored.length - 8] ^= 0xff;
      return stored;
    };
    const objects = {
      damaged,
      "bad checksum, short": badChecksum(7),
      "bad checksum, one chunk": badChecksum(65_536),
      "CRLF after the member": new Uint8Array([...small, 13, 10]),
      "junk after the member": new Uint8Array([...small, ...utf8("junk")]),
      "cut after the header": small.subarray(0, 10),
      "cut in the header": small.subarray(0, 5),
    };
    for (const [name, stored] of Object.entries(objects)) {
      for (const format of [undefined, "hex"] as const) {
        const { preview } = await run(stored, "doc.json.gz", {
          purpose: "source",
          request: { format },
          head: { contentEncoding: "gzip" },
        });
        expect({ name, kind: preview.kind, notices: preview.notices }).toEqual({
          name,
          kind: "hex",
          notices: [
            "The object's gzip data is damaged or breaks off before its end, and the preview has no decoded content to show, so its stored bytes are shown as hex.",
          ],
        });
        expect(dumpOf(preview)).toBe(stored.length);
        expect(preview.kind === "hex" && Buffer.from(preview.bytes).equals(stored)).toBe(true);
      }
    }
  });

  test("a gzip CSV or NDJSON with no whole record or line is shown as text, and no notice says that it is not", async () => {
    for (const [key, text, unit] of [
      ["rows.csv.gz", "id,name", "record"],
      ["rows.ndjson.gz", '{"id":1}', "line"],
    ] as const) {
      const stored = gz(utf8(text)).subarray(0, -8);
      const broken = (await run(stored, key)).preview;
      expect(broken).toMatchObject({ rows: { rows: [[1, text]] } });
      expect(broken.notices.slice(1)).toEqual([
        `The object's gzip data is damaged or breaks off before its end, so the last ${unit} may be incomplete and the object is shown as text.`,
      ]);
      const cut = (await run(stored, key, { limits: shrink({ decodedTextBytes: 5 }) })).preview;
      expect(cut.notices.slice(1)).toEqual([
        `The last ${unit} was cut by the 5-byte read, so the object is shown as text.`,
      ]);
    }
  });

  test("padding after the last gzip member is no cut, read whole or past the read", async () => {
    const stored = new Uint8Array([...gz(utf8('{"a":1}')), ...new Uint8Array(1_000)]);
    for (const limits of [S3_PREVIEW_LIMITS, shrink({ gzipFetchBytes: 100 })]) {
      const { preview } = await run(stored, "doc.json.gz", { limits });
      expect(preview).toMatchObject({ kind: "text", format: "json", language: "json", cut: false });
      expect(preview.notices).toHaveLength(1);
    }
  });

  test("the last CSV record and NDJSON line of a broken gzip stream are not told as cut by the read", async () => {
    const cases = [
      ["rows.csv.gz", "id,name\n1,a\n2,b", "record", "N-RECORD-CUT"],
      ["rows.ndjson.gz", '{"id":1}\n{"id":2', "line", "N-LINE-CUT"],
    ] as const;
    for (const [key, text, unit, cutId] of cases) {
      const stored = gz(utf8(text));
      const broken = (await run(stored.subarray(0, -8), key)).preview;
      expect(broken).toMatchObject({ cut: true, rows: { rows: [expect.anything()] } });
      expect(broken.notices.slice(1)).toEqual([
        `The object's gzip data is damaged or breaks off before its end, so the last ${unit} may be incomplete and is not shown.`,
      ]);
      const limits = shrink({ decodedTextBytes: text.length - 1 });
      const cut = (await run(stored.subarray(0, -8), key, { limits })).preview;
      expect(cut.notices.slice(1)).toEqual([previewSentence(cutId, { n: text.length - 1 })]);
    }
  });

  test("an object of one byte that starts no gzip data is told as no gzip data, not as broken", async () => {
    for (const byte of ["x", "\n"]) {
      expect((await run(utf8(byte), "f.csv.gz")).preview).toMatchObject({
        kind: "hex",
        notices: [
          "The object is marked as gzip but its bytes are not gzip data, so its stored bytes are shown as hex.",
        ],
      });
    }
  });

  test("nested gzip, bytes that are not gzip, an empty decoded output, and Parquet under gzip", async () => {
    expect((await run(gz(gz(utf8("x"))), "a.gz")).preview).toMatchObject({
      kind: "hex",
      notices: ["The decoded content is itself gzip data; the preview decodes one layer, so it is shown as hex."],
    });
    expect((await run(fixture("rows.csv"), "rows.csv", { head: { contentEncoding: "gzip" } })).preview).toMatchObject({
      kind: "hex",
      notices: ["The object is marked as gzip but its bytes are not gzip data, so its stored bytes are shown as hex."],
    });
    expect((await run(gz(new Uint8Array(0)), "e.gz")).preview).toEqual({
      kind: "empty",
      notices: ["The object is gzip-compressed and its decoded content is empty."],
    });
    expect((await run(gz(fixture("fx-zstd.parquet")), "f.parquet.gz")).preview).toMatchObject({
      kind: "hex",
      notices: [
        "A Parquet file stored compressed as a whole cannot be read by range, so the decoded bytes are shown as hex.",
        "The preview stops at 100 rows.",
      ],
    });
  });

  /** Bytes that no text check passes, and that gzip cannot make smaller. */
  const binary = (length: number): Uint8Array => {
    let state = 1;
    return Uint8Array.from({ length }, () => {
      state = (state * 48_271) % 2_147_483_647;
      return state & 0xff;
    });
  };
  /** The size a dump is of; the dump's bytes stay out of a failure's message. */
  const dumpOf = (preview: S3Preview): number | undefined | string =>
    preview.kind === "hex" ? preview.objectBytes : preview.kind;
  const dumpEnd = (preview: S3Preview): string | undefined => {
    const [part] = previewSourceParts(preview, { bucket: "b", key: "k" });
    if (!("text" in part)) throw new Error("the preview is not a dump");
    return part.text.split("\n").at(-2);
  };
  const shownOf = (decoded: number, stored: number): string =>
    `The object is gzip-compressed; the preview shows the first ${decoded.toLocaleString("en-US")} bytes of its decoded content, from the first ${stored.toLocaleString("en-US")} stored bytes.`;

  test("a gzip binary larger decoded than the preview reads: the dump names the bytes shown and no total", async () => {
    const stored = gz(binary(3_000_000));
    const zeros = gz(new Uint8Array(3_000_000));
    for (const [object, format] of [
      [stored, "hex"],
      [stored, undefined],
      [zeros, "hex"],
      [zeros, undefined],
    ] as const) {
      const { preview } = await run(object, "blob.bin.gz", {
        purpose: "source",
        request: { format },
        head: { contentEncoding: "gzip" },
      });
      expect(dumpOf(preview)).toBe(undefined);
      expect(preview.notices[0]).toBe(shownOf(65_536, Math.min(object.length, S3_PREVIEW_LIMITS.gzipFetchBytes)));
      expect(dumpEnd(preview)).toBe("The first 65,536 decoded bytes are shown, and more follow.");
    }
  });

  test("nested gzip and Parquet under gzip that are cut name no total either", async () => {
    const parquet = new Uint8Array(3_000_000);
    parquet.set(utf8("PAR1"));
    for (const object of [gz(gz(binary(3_000_000))), gz(parquet)]) {
      const { preview } = await run(object, "blob.gz", { purpose: "source" });
      expect(dumpOf(preview)).toBe(undefined);
      expect(dumpEnd(preview)).toBe("The first 65,536 decoded bytes are shown, and more follow.");
    }
  });

  test("a gzip binary decoded whole: its decoded length is the total, and a short one is shown whole", async () => {
    const stored = gz(binary(100_000));
    for (const format of ["hex", undefined] as const) {
      const { preview } = await run(stored, "blob.bin.gz", {
        purpose: "source",
        request: { format },
        head: { contentEncoding: "gzip" },
      });
      expect(dumpOf(preview)).toBe(100_000);
      expect(preview.notices[0]).toBe(shownOf(65_536, stored.length));
      expect(dumpEnd(preview)).toBe("The first 65,536 of 100,000 bytes are shown.");
    }
    const short = await run(gz(binary(40)), "blob.bin.gz", { purpose: "source" });
    expect(short.preview.notices[0]).toBe(shownOf(40, gz(binary(40)).length));
    expect(dumpEnd(short.preview)).toStartWith("00000020  ");
  });

  test("a gzip stream that breaks off before the dump is full does not say that more follow", async () => {
    const stored = gz(binary(1_000));
    const { preview } = await run(stored.subarray(0, stored.length - 8), "blob.bin.gz", { purpose: "source" });
    expect(dumpOf(preview)).toBe(1_000);
    expect(dumpEnd(preview)).toStartWith("000003e0  ");
  });

  test("a gzip stream that breaks off after the dump is full says that more follow", async () => {
    const stored = gz(binary(100_000));
    const { preview } = await run(stored.subarray(0, stored.length - 8), "blob.bin.gz", { purpose: "source" });
    expect(dumpOf(preview)).toBeUndefined();
    expect(dumpEnd(preview)).toBe("The first 65,536 decoded bytes are shown, and more follow.");
  });

  test("a short gzip member and padding past the read: nothing follows, so the dump does not say so", async () => {
    const stored = new Uint8Array([...gz(binary(40)), ...new Uint8Array(1_000_000)]);
    const { preview } = await run(stored, "blob.bin.gz", { purpose: "source" });
    expect(dumpOf(preview)).toBe(40);
    expect(dumpEnd(preview)).toStartWith("00000020  ");
  });

  test("damage in the decoded content past the dump: the dump says that more follow", async () => {
    const badChecksum = (length: number): Uint8Array => {
      const stored = gz(binary(length));
      stored[stored.length - 8] ^= 0xff;
      return stored;
    };
    const trailing = new Uint8Array([...gz(binary(100_000)), ...new Uint8Array(10).fill(7)]);
    for (const stored of [badChecksum(65_537), badChecksum(70_000), badChecksum(100_000), trailing]) {
      const { preview } = await run(stored, "blob.bin.gz", { purpose: "source" });
      expect(dumpOf(preview)).toBeUndefined();
      expect(dumpEnd(preview)).toBe("The first 65,536 decoded bytes are shown, and more follow.");
    }
  });

  test("the gzip sentence counts what is shown: the console's hex rows, and a text without its split character", async () => {
    const rows = await run(gz(binary(100_000)), "blob.bin.gz", { request: { maxRows: 5 } });
    expect(rows.preview.notices[0]).toStartWith(
      "The object is gzip-compressed; the preview shows the first 80 bytes of its decoded content,",
    );
    const text = await run(gz(utf8("aé€".repeat(10))), "a.txt.gz", { limits: shrink({ decodedTextBytes: 11 }) });
    expect(text.preview).toMatchObject({ kind: "text", cut: true, shownBytes: 9 });
    expect(text.preview.notices[0]).toStartWith(
      "The object is gzip-compressed; the preview shows the first 9 bytes of its decoded content,",
    );
  });

  test("another Content-Encoding is shown as stored bytes in hex", async () => {
    expect((await run(utf8("abc"), "a.txt", { head: { contentEncoding: "br" } })).preview).toMatchObject({
      kind: "hex",
      notices: [
        "The object is stored with Content-Encoding br, which the preview does not decode, so its stored bytes are shown as hex.",
      ],
    });
  });
});

describe("previewObject: the request is checked before any GET", () => {
  test("--max-rows 0, 501 and 1.5 are refused with R-MAX-ROWS", async () => {
    for (const maxRows of [0, 501, 1.5]) {
      const reader = fakeReader(fixture("rows.csv"));
      // oxlint-disable-next-line no-await-in-loop -- each value is checked on its own, against its own reader.
      await expect(run(fixture("rows.csv"), "rows.csv", { reader, request: { maxRows } })).rejects.toThrow(
        new QueryError("--max-rows takes a whole number from 1 to 500, the most rows a Studio result holds."),
      );
      expect(reader.calls).toEqual([]);
    }
  });

  test("a repeated column name and more than maxColumns names are refused before any GET, each with its own sentence", async () => {
    const repeated = fakeReader(fixture("rows.csv"));
    await expect(
      run(fixture("rows.csv"), "rows.csv", { reader: repeated, request: { columns: ["id", "name", "id"] } }),
    ).rejects.toThrow("The column list names id twice.");
    expect(repeated.calls).toEqual([]);
    const many = fakeReader(fixture("rows.csv"));
    await expect(
      run(fixture("rows.csv"), "rows.csv", {
        reader: many,
        request: { columns: ["a", "b"] },
        limits: shrink({ maxColumns: 1 }),
      }),
    ).rejects.toThrow("The column list holds more than 1 name.");
    expect(many.calls).toEqual([]);
    await expect(
      run(fixture("rows.csv"), "rows.csv", {
        request: { columns: ["a", "b", "c"] },
        limits: shrink({ maxColumns: 2 }),
      }),
    ).rejects.toThrow("The column list holds more than 2 names.");
  });

  test("--schema on CSV is refused with R-SCHEMA before any GET, and on bytes that turn out not to be Parquet after", async () => {
    const reader = fakeReader(fixture("rows.csv"));
    await expect(run(fixture("rows.csv"), "rows.csv", { reader, request: { schemaOnly: true } })).rejects.toThrow(
      "--schema applies only to a Parquet object.",
    );
    expect(reader.calls).toEqual([]);
    await expect(run(fixture("rows.csv"), "noext", { request: { schemaOnly: true } })).rejects.toThrow(
      "--schema applies only to a Parquet object.",
    );
    expect((await run(fixture("fx-zstd.parquet"), "f.parquet", { request: { schemaOnly: true } })).preview.kind).toBe(
      "parquet",
    );
  });

  test("an unknown --columns name on a row format propagates as R-COLUMN", async () => {
    await expect(run(fixture("rows.csv"), "rows.csv", { request: { columns: ["zz"] } })).rejects.toThrow(
      "The preview has no column zz.",
    );
  });
});

describe("previewObject: a row builder that throws falls back to text rows", () => {
  test("R-ROWS, with the text's lines as the grid", async () => {
    const deps = {
      ...PREVIEW_DEPS,
      rows: {
        ...PREVIEW_DEPS.rows,
        csv: () => {
          throw new Error("builder defect");
        },
      },
    };
    const object = fixture("rows.csv");
    const preview = await previewObject(
      {
        head: headOf(object, "rows.csv"),
        reader: fakeReader(object),
        request: {},
        purpose: "console",
        signal: new AbortController().signal,
      },
      deps,
    );
    expect(preview).toMatchObject({
      kind: "text",
      format: "csv",
      rows: {
        columns: [{ name: "line" }, { name: "text" }],
        rows: [
          [1, "id,name,amount"],
          [2, "1,alpha,1.5"],
          [3, "2,beta,3"],
          [4, '3,"gamma, delta",4.5'],
        ],
      },
      notices: ["The object's rows could not be built, so it is shown as text."],
    });
  });
});

describe("previewObject: hex rows for the console", () => {
  const binary = new Uint8Array(65_536).fill(0xff);
  const hexColumns = [
    { name: "offset", type: "text" },
    { name: "hex", type: "text" },
    { name: "text", type: "text" },
  ];

  test("a console hex preview carries maxRows rows of 16 bytes and ends with N-ROWS at that cap", async () => {
    for (const request of [{ maxRows: 10 }, { maxRows: 10, format: "hex" as const }]) {
      // oxlint-disable-next-line no-await-in-loop -- each request is checked in turn against its own fake reader
      const { preview } = await run(binary, "blob.bin", { request });
      if (preview.kind !== "hex") throw new Error(`expected hex, got ${preview.kind}`);
      expect(preview.rows?.columns).toEqual(hexColumns);
      expect(preview.rows?.rows).toHaveLength(10);
      expect(preview.notices.at(-1)).toBe(previewSentence("N-ROWS", { cap: 10 }));
      expect(preview.notices.at(-1)).toBe("The preview stops at 10 rows.");
    }
  });

  test("with no maxRows the console hex preview carries defaultRows rows and N-ROWS at that cap", async () => {
    const { preview } = await run(binary, "blob.bin");
    if (preview.kind !== "hex") throw new Error(`expected hex, got ${preview.kind}`);
    expect(preview.rows?.rows).toHaveLength(100);
    expect(preview.notices.at(-1)).toBe(previewSentence("N-ROWS", { cap: 100 }));
  });

  test("the Source tab's hex preview carries no rows", async () => {
    const { preview } = await run(binary, "blob.bin", { purpose: "source", request: { maxRows: 10 } });
    expect(preview.kind).toBe("hex");
    expect("rows" in preview).toBe(false);
  });

  test("an object of 32 bytes or fewer gives at most two rows and no N-ROWS", async () => {
    const { preview } = await run(new Uint8Array(32).fill(0xff), "small.bin", { request: { maxRows: 10 } });
    if (preview.kind !== "hex") throw new Error(`expected hex, got ${preview.kind}`);
    expect(preview.rows?.rows.length).toBeLessThanOrEqual(2);
    expect(preview.notices).not.toContain(previewSentence("N-ROWS", { cap: 10 }));
  });
});
