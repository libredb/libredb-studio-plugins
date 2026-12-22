/**
 * Unfinished multipart uploads: the two listings of the console, and the part of a bucket's Source that shows what
 * was started and never finished. The answers have the shapes the fixture servers gave on 2026-12-23: MinIO and Silo
 * ignore max-uploads and match a prefix against a whole key only, and Ceph answers NoSuchKey for an upload it does not
 * hold.
 */
import { describe, expect, test } from "bun:test";
import type { ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { parseS3Command, type ParsedS3Command } from "../../src/console/commands";
import { executeS3Command } from "../../src/console/execute";
import { s3Result } from "../../src/console/results";
import { readS3ObjectSource } from "../../src/objects";
import { errorXml, type FakeS3Answer, type FakeS3Handler, fakeS3Surface, xmlAnswer } from "../helpers/fake-transport";

const CALL = { signal: new AbortController().signal, deadline: Date.now() + 60_000 };
const NOW = Date.parse("2026-12-23T12:00:00.000Z");

function parsed(text: string): ParsedS3Command {
  const read = parseS3Command(text, {});
  if (!read.ok) throw new Error(read.refusal.message);
  return read.parsed;
}

function refused(text: string): string {
  const read = parseS3Command(text, {});
  if (read.ok) throw new Error(`accepted: ${text}`);
  return read.refusal.message;
}

const upload = (key: string, id: string, initiated?: string): string =>
  `<Upload><Key>${key}</Key><UploadId>${id}</UploadId><Initiator><ID>me</ID></Initiator><StorageClass>STANDARD</StorageClass>${initiated === undefined ? "" : `<Initiated>${initiated}</Initiated>`}</Upload>`;
const uploads = (entries: string, truncated = false): FakeS3Answer =>
  xmlAnswer(
    `<ListMultipartUploadsResult><Bucket>sales</Bucket><MaxUploads>1000</MaxUploads><IsTruncated>${truncated}</IsTruncated>${entries}</ListMultipartUploadsResult>`,
  );
const part = (n: number, size: number): string =>
  `<Part><PartNumber>${n}</PartNumber><LastModified>2026-12-20T10:00:00.000Z</LastModified><ETag>&#34;e${n}&#34;</ETag><Size>${size}</Size></Part>`;
const parts = (entries: string, truncated = false): FakeS3Answer =>
  xmlAnswer(
    `<ListPartsResult><Bucket>sales</Bucket><Key>a.bin</Key><UploadId>u1</UploadId><IsTruncated>${truncated}</IsTruncated>${entries}</ListPartsResult>`,
  );

const UPLOADS = "aws s3api list-multipart-uploads --bucket sales";
const PARTS = "aws s3api list-parts --bucket sales --key a.bin --upload-id u1";

async function run(text: string, handler: FakeS3Handler) {
  const { surface, fake } = fakeS3Surface(handler);
  const command = parsed(text);
  const outcome = await executeS3Command(surface, command, { call: CALL, now: () => NOW });
  return { lines: fake.lines(), result: s3Result(outcome, command, 1) };
}

describe("the commands", () => {
  test("list-multipart-uploads takes a bucket, a prefix and a bound", () => {
    expect(parsed(UPLOADS).command).toEqual({
      kind: "list-multipart-uploads",
      bucket: "sales",
      prefix: "",
      maxItems: 500,
    });
    expect(parsed(`${UPLOADS} --prefix 2026/ --max-items 7`).command).toMatchObject({ prefix: "2026/", maxItems: 7 });
    expect(refused("aws s3api list-multipart-uploads")).toBe(
      "list-multipart-uploads needs --bucket: write --bucket followed by the bucket's name.",
    );
  });

  test("list-parts takes one upload of one key, and needs its id", () => {
    expect(parsed(`${PARTS} --max-items 9`).command).toEqual({
      kind: "list-parts",
      bucket: "sales",
      key: "a.bin",
      uploadId: "u1",
      maxItems: 9,
    });
    const needed =
      "list-parts needs --upload-id: write --upload-id followed by the id list-multipart-uploads shows under UploadId.";
    expect(refused("aws s3api list-parts --bucket sales --key a.bin")).toBe(needed);
    expect(refused("aws s3api list-parts --bucket sales --key a.bin --upload-id ''")).toBe(needed);
    expect(refused(`aws s3api list-parts --bucket sales --key a.bin --upload-id ${"u".repeat(1_025)}`)).toBe(
      "--upload-id is longer than 1,024 bytes, the longest Studio sends.",
    );
  });

  test("the paging options the AWS CLI has beside these are refused with the reason", () => {
    for (const flag of [
      "--starting-token t",
      "--page-size 5",
      "--key-marker k",
      "--upload-id-marker u",
      "--max-uploads 5",
    ])
      expect(refused(`${UPLOADS} ${flag}`)).toBe(
        `${flag.split(" ")[0]} is refused on list-multipart-uploads: Studio reads one page of uploads, at most 500 entries, and does not read on in this version.`,
      );
    for (const flag of ["--starting-token t", "--page-size 5", "--part-number-marker 5", "--max-parts 5"])
      expect(refused(`${PARTS} ${flag}`)).toBe(
        `${flag.split(" ")[0]} is refused on list-parts: Studio reads one page of parts, at most 500 entries, and does not read on in this version.`,
      );
  });
});

describe("list-multipart-uploads", () => {
  test("one request, with no encoding type, which Ceph would apply without saying so", async () => {
    const { lines, result } = await run(`${UPLOADS} --prefix 'a b' --max-items 5`, () =>
      uploads(upload("a b+c.bin", "u1", "2026-12-20T10:00:00.000Z") + upload("a bc", "u2")),
    );
    expect(lines).toEqual(["GET /sales?max-uploads=5&prefix=a%20b&uploads="]);
    expect(result.fields).toEqual(["Key", "UploadId", "Initiated", "StorageClass"]);
    expect(result.rows).toEqual([
      { Key: "a b+c.bin", UploadId: "u1", Initiated: "2026-12-20T10:00:00.000Z", StorageClass: "STANDARD" },
      { Key: "a bc", UploadId: "u2", Initiated: null, StorageClass: "STANDARD" },
    ]);
  });

  test("a cut listing says so, whether the server cut it or ignored the bound", async () => {
    const more = "The server holds more unfinished uploads than this page shows: narrow --prefix to see the rest.";
    const cut = await run(`${UPLOADS} --max-items 1`, () => uploads(upload("a", "u1"), true));
    expect(JSON.stringify(cut.result)).toContain(more);
    const ignored = await run(`${UPLOADS} --max-items 1`, () => uploads(upload("a", "u1") + upload("b", "u2")));
    expect(ignored.result.rows).toHaveLength(1);
    expect(JSON.stringify(ignored.result)).toContain(more);
    const whole = await run(UPLOADS, () => uploads(upload("a", "u1")));
    expect(JSON.stringify(whole.result)).not.toContain(more);
  });

  test("none is said, and with a prefix also what MinIO makes of one", async () => {
    expect(JSON.stringify((await run(UPLOADS, () => uploads(""))).result)).toContain(
      "The bucket has no unfinished uploads.",
    );
    expect(JSON.stringify((await run(`${UPLOADS} --prefix a/`, () => uploads(""))).result)).toContain(
      "No unfinished upload has a key that begins with this prefix. MinIO and Silo find one only by its whole key: leave out --prefix to see every upload.",
    );
  });

  test("an answer that is not an upload listing is refused", async () => {
    for (const body of [
      "<ListBucketResult/>",
      "<ListMultipartUploadsResult><Upload><Key>a</Key></Upload></ListMultipartUploadsResult>",
    ])
      await expect(run(UPLOADS, () => xmlAnswer(body))).rejects.toThrow(
        'The endpoint answered list unfinished uploads in bucket "sales" with something that is not an S3 answer',
      );
  });

  test("a server without multipart listings, and a key that may not read them", async () => {
    await expect(run(UPLOADS, () => xmlAnswer(errorXml("NotImplemented", "no"), 501))).rejects.toThrow(
      'This server does not implement ListMultipartUploads, so it cannot list unfinished uploads in bucket "sales": it answered 501 Not Implemented.',
    );
    await expect(run(UPLOADS, () => xmlAnswer(errorXml("AccessDenied", "no"), 403))).rejects.toThrow(
      'This access key may not list unfinished uploads in bucket "sales" (s3:ListBucketMultipartUploads).',
    );
  });
});

describe("list-parts", () => {
  test("the parts of one upload, its id encoded in the query", async () => {
    const { lines, result } = await run(
      "aws s3api list-parts --bucket sales --key 'a b.bin' --upload-id '2~a/b+c=' --max-items 5",
      () => parts(part(1, 5_242_880) + part(2, 4)),
    );
    expect(lines).toEqual(["GET /sales/a%20b.bin?max-parts=5&uploadId=2~a%2Fb%2Bc%3D"]);
    expect(result.fields).toEqual(["PartNumber", "Size", "LastModified", "ETag"]);
    expect(result.rows).toEqual([
      { PartNumber: 1, Size: 5_242_880, LastModified: "2026-12-20T10:00:00.000Z", ETag: '"e1"' },
      { PartNumber: 2, Size: 4, LastModified: "2026-12-20T10:00:00.000Z", ETag: '"e2"' },
    ]);
  });

  test("a cut listing and an upload without a part are said", async () => {
    const more = "The upload has more parts than this page shows: --max-items takes up to 500.";
    expect(JSON.stringify((await run(PARTS, () => parts(part(1, 5), true))).result)).toContain(more);
    const ignored = await run(`${PARTS} --max-items 1`, () => parts(part(1, 5) + part(2, 5)));
    expect(ignored.result.rows).toHaveLength(1);
    expect(JSON.stringify(ignored.result)).toContain(more);
    expect(JSON.stringify((await run(PARTS, () => parts(""))).result)).toContain("The upload has no parts yet.");
  });

  test("an id that is not in the server's form is refused as the server says, as RustFS does", async () => {
    await expect(run(PARTS, () => xmlAnswer(errorXml("InvalidArgument", "no"), 400))).rejects.toThrow(
      'The server refuses the upload id "u1": it is not one it gave out.',
    );
  });

  test("an upload the server does not hold is named, in either server's words for it", async () => {
    for (const code of ["NoSuchUpload", "NoSuchKey"])
      await expect(run(PARTS, () => xmlAnswer(errorXml(code, "no"), 404))).rejects.toThrow(
        'The server has no unfinished upload "u1" of "a.bin" in bucket "sales": it was completed or aborted, or never started.',
      );
  });
});

describe("the Unfinished uploads part of a bucket's Source", () => {
  const isUploads = (request: Parameters<FakeS3Handler>[0]) => request.target.query.endsWith("uploads=");
  const open = async (answer: FakeS3Answer): Promise<ObjectSourcePart> => {
    const { surface, fake } = fakeS3Surface((request) =>
      isUploads(request) ? answer : xmlAnswer(errorXml("NotImplemented", "no"), 501),
    );
    const document = await readS3ObjectSource(
      surface,
      ["sales"],
      "bucket",
      undefined,
      CALL,
      async () => [],
      () => NOW,
    );
    expect(fake.lines()).toContain("GET /sales?max-uploads=1000&prefix=&uploads=");
    const found = document.parts.at(-1) as ObjectSourcePart;
    expect({ id: found.id, label: found.label }).toEqual({ id: "uploads", label: "Unfinished uploads" });
    return found;
  };
  const json = async (answer: FakeS3Answer): Promise<Record<string, unknown>> => {
    const found = await open(answer);
    if (!("text" in found)) throw new Error(found.unavailable);
    return JSON.parse(found.text) as Record<string, unknown>;
  };

  test("the oldest first, each with its age, and one without a start time last", async () => {
    expect(
      await json(
        uploads(
          upload("a", "u1", "2026-12-23T11:15:00.000Z") +
            upload("b", "u2") +
            upload("c", "u3", "2026-12-11T11:00:00.000Z") +
            upload("d", "u4", "2026-12-23T07:00:00.000Z") +
            upload("e", "u5", "2026-12-23T12:00:30.000Z"),
        ),
      ),
    ).toEqual({
      bucket: "sales",
      list_parts_with: "aws s3api list-parts --bucket sales --key KEY --upload-id UPLOAD_ID",
      uploads: [
        { key: "c", upload_id: "u3", started: "2026-12-11T11:00:00.000Z", age: "12 days" },
        { key: "d", upload_id: "u4", started: "2026-12-23T07:00:00.000Z", age: "5 hours" },
        { key: "a", upload_id: "u1", started: "2026-12-23T11:15:00.000Z", age: "45 minutes" },
        { key: "e", upload_id: "u5", started: "2026-12-23T12:00:30.000Z", age: "0 minutes" },
        { key: "b", upload_id: "u2", started: null, age: null },
      ],
    });
  });

  test("100 are shown, with the number there are and the command that lists more", async () => {
    const many = Array.from({ length: 130 }, (_, n) =>
      upload(`k${n}`, `u${n}`, new Date(NOW - (n + 1) * 3_600_000).toISOString()),
    ).join("");
    const shown = await json(uploads(many));
    expect((shown.uploads as { key: string }[]).map((one) => one.key)).toEqual(
      Array.from({ length: 100 }, (_, n) => `k${129 - n}`),
    );
    expect(shown.note).toBe(
      "These are the oldest 100 of 130 unfinished uploads. The console lists up to 500: aws s3api list-multipart-uploads --bucket sales",
    );
    const cut = await json(uploads(upload("a", "u1", "2026-12-22T12:00:00.000Z"), true));
    expect(cut.note).toBe(
      "The server listed 1 unfinished upload and has more, so an older one may be missing here. The console lists up to 500: aws s3api list-multipart-uploads --bucket sales",
    );
  });

  test("a bucket without one says so, and a server that lists none loses that part alone", async () => {
    expect(await open(uploads(""))).toEqual({
      id: "uploads",
      label: "Unfinished uploads",
      unavailable: "This bucket has no unfinished uploads.",
      statement: true,
    });
    expect(await open(xmlAnswer(errorXml("NotImplemented", "no"), 501))).toEqual({
      id: "uploads",
      label: "Unfinished uploads",
      unavailable:
        'This server does not implement ListMultipartUploads, so it cannot list unfinished uploads in bucket "sales": it answered 501 Not Implemented.',
    });
  });
});
