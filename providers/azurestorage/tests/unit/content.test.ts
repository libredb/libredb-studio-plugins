/** A blob as a file, range by range of one state, and the beginning of it in the Source tab. */
import { describe, expect, test } from "bun:test";
import type { ContentReadRequest } from "@libredb/provider-sdk/calls";
import { readBlob, statBlob } from "../../src/content";
import { AzureError } from "../../src/errors";
import { hexLines, previewOf } from "../../src/preview";
import { BLOB_ARCHIVED, BLOB_ON_ITS_WAY } from "../../src/refusals";
import { answerOf, refusal, sending } from "../helpers/answers";
import { CAPTURES } from "../helpers/captures";

const BLOB = { container: "trial", blob: "a/1.csv" };
const HEAD = { "content-length": "17", etag: '"0x1"', "content-type": "text/csv" };

describe("what a blob is as a file", () => {
  const stat = (headers: Readonly<Record<string, string>>) =>
    statBlob(sending({ blob: () => answerOf("", headers) }).send, BLOB);

  test("is its size, its state, its name and its type", async () => {
    expect(await stat(CAPTURES.blob.headers)).toEqual({
      size: 17,
      revision: `etag:${CAPTURES.blob.headers.etag!.slice(1, -1)}`,
      fileName: "1.csv",
      mediaType: "text/csv",
    });
    expect(await stat({ ...HEAD, "content-length": "0" })).toMatchObject({ size: 0 });
  });

  test.each(["", "x".repeat(1_024)])("has no type where the server names none that is whole (%#)", async (type) => {
    expect(await stat({ ...HEAD, "content-type": type })).toMatchObject({ mediaType: null });
  });

  test("cannot be taken out of the archive, or on its way", async () => {
    expect(await stat(CAPTURES["blob, archived"].headers)).toEqual({ unavailable: BLOB_ARCHIVED });
    expect(
      await stat({ ...HEAD, "x-ms-access-tier": "Archive", "x-ms-archive-status": "rehydrate-pending-to-hot" }),
    ).toEqual({ unavailable: BLOB_ON_ITS_WAY });
  });

  test.each([{ "content-length": "x" }, { etag: 'W/"0x1"' }, { etag: '""' }])("with %j is not told", async (header) => {
    expect(await stat({ ...HEAD, ...header })).toEqual({
      unavailable:
        "The server names no size or no state of this blob, so a change between two reads would not be seen and the blob is not handed over.",
    });
  });

  test("is refused as the blob's own, and a refused sign-in is the connection's", async () => {
    const refused = (error: AzureError) => statBlob(sending({ blob: () => error }).send, BLOB);
    expect(await refused(refusal(404, "query"))).toEqual({ unavailable: "No." });
    expect(await refused(refusal(403, "permission"))).toEqual({ unavailable: "No." });
    await expect(refused(refusal(403, "authentication"))).rejects.toThrow("No.");
    await expect(refused(new AzureError("connection", "Gone."))).rejects.toThrow("Gone.");
  });
});

describe("a range of a blob", () => {
  const request = (more: Partial<ContentReadRequest> = {}): ContentReadRequest => ({
    action: "read",
    path: ["trial/a/1.csv"],
    kind: "blob",
    revision: "etag:0x1",
    size: 10,
    offset: 4,
    length: 3,
    ...more,
  });
  const headers = { etag: '"0x1"', "content-range": "bytes 4-6/10" };
  const read = (answer: ReturnType<typeof answerOf> | AzureError, more?: Partial<ContentReadRequest>) => {
    const { send, sent } = sending({ bytes: () => answer });
    return readBlob(send, BLOB, request(more)).then((result) => ({ result, sent }));
  };

  test("is asked for by its state, and no further than its end", async () => {
    const { result, sent } = await read(answerOf("456", headers));
    expect(result).toEqual({ bytes: Buffer.from("456") });
    expect(sent).toEqual([{ row: "bytes", ...BLOB, from: 4, to: 6, etag: "0x1" }]);
    const last = await read(answerOf("89", { ...headers, "content-range": "bytes 8-9/10" }), { offset: 8, length: 99 });
    expect(last.sent).toMatchObject([{ from: 8, to: 9 }]);
  });

  test.each([404, 412, 416])("refused with %d is of a blob that is another now", async (status) => {
    expect((await read(refusal(status, "query"))).result).toEqual({ changed: true });
  });

  test.each([{ etag: '"0x2"' }, { "content-range": "bytes 4-6/11" }])("with %j is another blob's", async (header) => {
    expect((await read(answerOf("456", { ...headers, ...header }))).result).toEqual({ changed: true });
  });

  test.each([
    ["45", headers],
    ["456", { etag: '"0x1"' }],
    ["456", { ...headers, "content-range": "bytes 3-5/10" }],
    ["456", { ...headers, "content-range": "bytes 4-7/10" }],
  ])("%j with %j is not the one asked for", async (bytes, given) => {
    await expect(read(answerOf(bytes, given))).rejects.toThrow("The server answered another range");
  });

  test("of a state no blob was said to be in is not asked for", async () => {
    for (const revision of ["", "0x1", 'etag:"0x1"', "etag:a\r\nb"]) {
      const { send, sent } = sending({});
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its own.
      await expect(readBlob(send, BLOB, request({ revision }))).rejects.toThrow("The state is not one");
      expect(sent).toEqual([]);
    }
  });

  test("that is refused for another reason fails", async () => {
    await expect(read(refusal(403, "permission"))).rejects.toThrow("No.");
  });
});

describe("the beginning of a blob", () => {
  async function preview(bytes: Uint8Array | string | AzureError, headers: Readonly<Record<string, string>> = {}) {
    const size = bytes instanceof AzureError ? 5 : Buffer.byteLength(bytes as string);
    const { send, sent } = sending({
      bytes: ({ from, to }) =>
        bytes instanceof AzureError ? bytes : answerOf(Buffer.from(bytes as string).subarray(from, to + 1)),
    });
    const head = answerOf("", { etag: '"0x1"', "content-length": String(size), ...headers });
    return { part: await previewOf(send, BLOB, head), sent };
  }

  test("is its text, whole where it is short", async () => {
    const { part, sent } = await preview("a,ü\r\n\t1");
    expect(part).toEqual({
      id: "preview",
      label: "Preview",
      text: "a,ü\r\n\t1",
      language: "plaintext",
      form: "partial",
      origin: "stored",
    });
    expect(sent).toEqual([{ row: "bytes", ...BLOB, from: 0, to: 7, etag: "0x1" }]);
  });

  test("ends before a character that is cut at 64 KiB", async () => {
    const text = `x${"ü".repeat(40_000)}`;
    const { part, sent } = await preview(text);
    expect(sent).toMatchObject([{ from: 0, to: 65_535 }]);
    expect(part).toMatchObject({
      text: text.slice(0, 32_768),
      truncated: { limit: 65_536, reason: "The first 64 KB of 78.13 KB." },
    });
  });

  test.each([
    ["bytes that are no text", Uint8Array.of(0x89, 0x50, 0x4e, 0x47)],
    ["a character that is broken at the end", Uint8Array.of(0x61, 0xc3)],
    ["a control character", "a\u0000b"],
    ["nothing but blanks", " \n "],
  ])("is hex for %s", async (_what, bytes) => {
    expect((await preview(bytes)).part).toMatchObject({
      label: "Preview in hex",
      origin: "rendered",
      text: hexLines(Buffer.from(bytes as string)),
    });
  });

  test("in hex is its first 256 bytes", async () => {
    const { part } = await preview(new Uint8Array(1_000));
    expect((part as { text: string }).text.split("\n")).toHaveLength(16);
    expect(part).toMatchObject({ truncated: { limit: 256, reason: "The first 256 B of 1000 B." } });
  });

  test("names the encoding it is stored in", async () => {
    const { part } = await preview(Uint8Array.of(0x1f, 0x8b), { "content-encoding": "gzip\u202e" });
    expect(part).toMatchObject({ label: "Preview in hex, stored as gzip\\u202e" });
  });

  test("is not asked for where there is none", async () => {
    const empty = await preview("");
    expect(empty).toEqual({
      part: { id: "preview", label: "Preview", unavailable: "The blob is empty.", statement: true },
      sent: [],
    });
    const archived = await preview("x", { "x-ms-access-tier": "Archive" });
    expect(archived.part).toEqual({ id: "preview", label: "Preview", unavailable: BLOB_ARCHIVED });
    const unstated = await preview("x", { etag: "" });
    expect(unstated.part).toHaveProperty("unavailable");
    expect([...archived.sent, ...unstated.sent]).toEqual([]);
  });

  test("says why it is refused", async () => {
    expect((await preview(refusal(412, "query", "Changed."))).part).toMatchObject({ unavailable: "Changed." });
    await expect(preview(new AzureError("timeout", "Late."))).rejects.toThrow("Late.");
  });
});

test("a line of hex is the place, 16 bytes and their signs", () => {
  expect(hexLines(Buffer.from("0123456789abcdef\u0000z"))).toBe(
    [
      "00000000  30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66  0123456789abcdef",
      `00000010  00 7a${" ".repeat(43)} .z`,
    ].join("\n"),
  );
});
