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
import { S3_ERROR_SENTENCES } from "../../src/errors";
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
/** What every list of uploads says, since the package cannot tell which server it reads. */
const SINCE_START =
  "MinIO and Silo list only those started since the server last started: --prefix with its whole key finds an older one.";
const SINCE_START_SOURCE =
  "MinIO and Silo list only those started since the server last started: in the console, list-multipart-uploads with a whole key as --prefix finds an older one.";
const PARTS = "aws s3api list-parts --bucket sales --key a.bin --upload-id u1";

async function run(text: string, handler: FakeS3Handler) {
  const { surface, fake } = fakeS3Surface(handler);
  const command = parsed(text);
  const outcome = await executeS3Command(surface, command, { call: CALL, now: () => NOW });
  const result = s3Result(outcome, command, 1);
  return { lines: fake.lines(), result, notices: (result.warnings ?? []).map(({ message }) => message) };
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
    expect(refused(`${UPLOADS} --request-payer requester`)).toContain("--request-payer is refused");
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
    expect(refused(`aws s3api list-parts --bucket sales --key a.bin --upload-id ${"\u00fc".repeat(513)}`)).toContain(
      "longer than 1,024 bytes",
    );
    expect(
      parsed(`aws s3api list-parts --bucket sales --key a.bin --upload-id ${"u".repeat(1_024)}`).command,
    ).toHaveProperty("uploadId", "u".repeat(1_024));
    expect(refused(`${PARTS} --request-payer requester`)).toContain("--request-payer is refused");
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
      uploads(upload("a b+c.bin", "u1", "2026-12-20T10:00:00.000Z") + upload("a bc", "u2") + upload("a bd", "u3", "")),
    );
    expect(lines).toEqual(["GET /sales?max-uploads=5&prefix=a%20b&uploads="]);
    expect(result.fields).toEqual(["Key", "UploadId", "Initiated", "StorageClass"]);
    expect(result.rows).toEqual([
      { Key: "a b+c.bin", UploadId: "u1", Initiated: "2026-12-20T10:00:00.000Z", StorageClass: "STANDARD" },
      { Key: "a bc", UploadId: "u2", Initiated: null, StorageClass: "STANDARD" },
      { Key: "a bd", UploadId: "u3", Initiated: null, StorageClass: "STANDARD" },
    ]);
  });

  test("a start time is written as every other date is, and an empty storage class, as Silo sends one, is none", async () => {
    const { result } = await run(UPLOADS, () =>
      uploads(upload("a", "u1", "2026-12-20T10:00:00Z").replace("STANDARD", "")),
    );
    expect(result.rows).toEqual([
      { Key: "a", UploadId: "u1", Initiated: "2026-12-20T10:00:00.000Z", StorageClass: null },
    ]);
  });

  test("a listing of the whole bucket says which uploads MinIO and Silo leave out of it, however many it holds", async () => {
    expect((await run(UPLOADS, () => uploads(upload("a", "u1")))).notices).toEqual([SINCE_START]);
    expect((await run(UPLOADS, () => uploads(""))).notices).toEqual([
      `The server lists no unfinished uploads in this bucket. ${SINCE_START}`,
    ]);
    // A prefix that is an upload's whole key finds one from before the restart too.
    expect((await run(`${UPLOADS} --prefix a`, () => uploads(upload("a", "u1")))).notices).toEqual([]);
    expect((await run(`${UPLOADS} --prefix a/`, () => uploads(""))).notices).toEqual([
      "The server lists no unfinished upload for this prefix. MinIO and Silo match only a whole key: without --prefix they list those started since the server last started.",
    ]);
  });

  test("an upload without an id is no answer of S3's", async () => {
    await expect(run(UPLOADS, () => uploads(upload("a", "")))).rejects.toThrow("something that is not an S3 answer");
  });

  test("a cut listing says so, whether the server cut it or ignored the bound", async () => {
    const more =
      "The server holds more unfinished uploads than this page shows: narrow --prefix to see others, which on MinIO and Silo takes a whole key.";
    const cut = await run(`${UPLOADS} --max-items 1`, () => uploads(upload("a", "u1"), true));
    expect(JSON.stringify(cut.result)).toContain(more);
    const ignored = await run(`${UPLOADS} --max-items 1`, () => uploads(upload("a", "u1") + upload("b", "u2")));
    expect(ignored.result.rows).toHaveLength(1);
    expect(JSON.stringify(ignored.result)).toContain(more);
    const whole = await run(`${UPLOADS} --max-items 1`, () => uploads(upload("a", "u1")));
    expect(whole.notices).toEqual([SINCE_START]);
    expect(whole.result.columnTypes).toEqual({ Initiated: "timestamp" });
    // A page of nothing that the server cut is not a bucket without uploads.
    const empty = await run(UPLOADS, () => uploads("", true));
    expect(empty.notices).toEqual([more, SINCE_START]);
  });

  test("an answer that is not an upload listing is refused", async () => {
    for (const body of [
      "<ListBucketResult/>",
      "<ListMultipartUploadsResult><Upload><Key>a</Key></Upload></ListMultipartUploadsResult>",
      "<ListMultipartUploadsResult><Upload><UploadId>u</UploadId></Upload></ListMultipartUploadsResult>",
    ])
      await expect(run(UPLOADS, () => xmlAnswer(body))).rejects.toThrow(
        'The endpoint answered list unfinished uploads in bucket "sales" with something that is not an S3 answer',
      );
  });

  test("an answer too long to read, and one that holds a character no XML carries, are named as what they are", async () => {
    // MinIO and Silo send every upload whatever the bound, each of some eleven elements.
    const many = "<Upload><Key>a</Key><UploadId>u</UploadId></Upload>".repeat(33_400);
    await expect(run(UPLOADS, () => uploads(many))).rejects.toThrow(
      'The server\'s answer to list unfinished uploads in bucket "sales" passed 100,000 XML elements, the most Studio reads for it, so it was dropped: list-multipart-uploads with --prefix reads fewer, on MinIO and Silo those of one whole key.',
    );
    // Ceph writes the raw byte, or a reference to it, into the listing.
    for (const key of ["ctl/x\u0001y", "ctl/x&#x1;y"])
      await expect(run(UPLOADS, () => uploads(upload(key, "u1")))).rejects.toThrow(
        'The server\'s answer to list unfinished uploads in bucket "sales" holds a character that XML cannot carry, such as a control character in a key, so no part of it can be read.',
      );
  });

  test("a key the server could not write is pointed out, since its upload is not found by it", async () => {
    // Silo and MinIO write U+FFFD for a control character of a key.
    const { result, notices } = await run(UPLOADS, () =>
      uploads(upload("ctl/x\ufffdy", "u1") + upload("ctl/z\ufffd", "u2") + upload("a", "u3")),
    );
    expect(result.rows).toHaveLength(3);
    expect(notices).toEqual([
      SINCE_START,
      "2 key(s) hold the replacement character U+FFFD, which a server writes for a character it cannot send: list-parts may not find such an upload.",
    ]);
  });

  test("a long key or id is cut in its cell, and the cut is said", async () => {
    const long = "k".repeat(70_000);
    const { result, notices } = await run(UPLOADS, () => uploads(upload(long, long).replace("STANDARD", long)));
    const [row] = result.rows as { Key: string; UploadId: string; StorageClass: string }[];
    expect([row.Key, row.UploadId, row.StorageClass].every(({ length }) => length < 70_000)).toBe(true);
    expect(notices.join(" ")).toContain("3 cell(s) were cut");
    const tagged = await run(PARTS, () => parts(part(1, 5).replace("e1", long)));
    expect(tagged.notices.join(" ")).toContain("1 cell(s) were cut");
  });

  test("a prefix with dot segments a server refuses is named as that", async () => {
    await expect(
      run(`${UPLOADS} --prefix a/../b`, () => xmlAnswer(errorXml("InvalidArgument", "no"), 400)),
    ).rejects.toThrow(S3_ERROR_SENTENCES.dotSegment);
  });

  test("a bound outside what S3 takes never leaves", async () => {
    const { surface, fake } = fakeS3Surface(() => uploads(""));
    const { client } = surface;
    expect(() => client.listMultipartUploads({ bucket: "sales", prefix: "", maxUploads: 1_001 }, CALL)).toThrow();
    expect(() => client.listParts({ bucket: "sales", key: "a", uploadId: "u", maxParts: 0 }, CALL)).toThrow();
    expect(fake.lines()).toEqual([]);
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
    const bare = await run(PARTS, () => parts(part(1, 5).replace("10:00:00.000Z", "10:00:00Z")));
    expect(bare.result.rows[0]?.LastModified).toBe("2026-12-20T10:00:00.000Z");
  });

  test("a cut listing and an upload without a part are said", async () => {
    const more =
      "The upload has more parts than this page shows: Studio shows at most 500 of them and does not read on in this version.";
    expect(JSON.stringify((await run(PARTS, () => parts(part(1, 5), true))).result)).toContain(more);
    const ignored = await run(`${PARTS} --max-items 1`, () => parts(part(1, 5) + part(2, 5)));
    expect(ignored.result.rows).toHaveLength(1);
    expect(JSON.stringify(ignored.result)).toContain(more);
    expect((await run(PARTS, () => parts(""))).notices).toEqual(["The upload has no parts yet."]);
    expect((await run(PARTS, () => parts("", true))).notices).toEqual([more]);
    const exact = await run(`${PARTS} --max-items 2`, () => parts(part(1, 5) + part(2, 5)));
    expect(exact.notices).toEqual([]);
    expect(exact.result.columnTypes).toEqual({ LastModified: "timestamp" });
  });

  test("an answer that is not a part listing is refused", async () => {
    for (const body of [
      "<ListBucketResult/>",
      "<ListPartsResult><Part><Size>5</Size></Part></ListPartsResult>",
      "<ListPartsResult><Part><PartNumber>1</PartNumber></Part></ListPartsResult>",
    ])
      await expect(run(PARTS, () => xmlAnswer(body))).rejects.toThrow("something that is not an S3 answer");
  });

  test("an id is named whole, so two that differ at their ends can be told apart", async () => {
    // MinIO, Silo and RustFS write 124 characters.
    const id = `${"u".repeat(120)}WXYZ`;
    for (const code of ["NoSuchUpload", "InvalidArgument"])
      await expect(
        run(`aws s3api list-parts --bucket sales --key a.bin --upload-id ${id}`, () =>
          xmlAnswer(errorXml(code, "no"), 400),
        ),
      ).rejects.toThrow(`"${id}"`);
  });

  test("a key with dot segments is refused as that key, not as a wrong id", async () => {
    await expect(
      run("aws s3api list-parts --bucket sales --key a/../b --upload-id u1", () =>
        xmlAnswer(errorXml("InvalidArgument", "no"), 400),
      ),
    ).rejects.not.toThrow("upload id");
  });

  test("an id that is not in the server's form is refused as the server says, as RustFS does", async () => {
    await expect(run(PARTS, () => xmlAnswer(errorXml("InvalidArgument", "no"), 400))).rejects.toThrow(
      'The server refuses the upload id "u1": it is not one it gave out.',
    );
  });

  test("an upload the server does not hold is named, in either server's words for it", async () => {
    for (const code of ["NoSuchUpload", "NoSuchKey"])
      await expect(run(PARTS, () => xmlAnswer(errorXml(code, "no"), 404))).rejects.toThrow(
        'The server has no unfinished upload "u1" of "a.bin" in bucket "sales": it was completed or aborted, or never started, or its key or its bucket is another one.',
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
      list_parts_with: "aws s3api list-parts --bucket sales --key=KEY --upload-id=UPLOAD_ID",
      uploads: [
        { key: "c", upload_id: "u3", started: "2026-12-11T11:00:00.000Z", age: "12 days" },
        { key: "d", upload_id: "u4", started: "2026-12-23T07:00:00.000Z", age: "5 hours" },
        { key: "a", upload_id: "u1", started: "2026-12-23T11:15:00.000Z", age: "45 minutes" },
        { key: "e", upload_id: "u5", started: "2026-12-23T12:00:30.000Z", age: "0 minutes" },
        { key: "b", upload_id: "u2", started: null, age: null },
      ],
      note: SINCE_START_SOURCE,
    });
  });

  test("an age is in whole units, each beginning where the one below it ends", async () => {
    const age = async (ms: number): Promise<unknown> =>
      ((await json(uploads(upload("a", "u", new Date(NOW - ms).toISOString())))).uploads as { age: string }[])[0]?.age;
    const minute = 60_000;
    expect(await age(minute)).toBe("1 minute");
    expect(await age(60 * minute - 1)).toBe("59 minutes");
    expect(await age(60 * minute)).toBe("1 hour");
    expect(await age(1_440 * minute - 1)).toBe("23 hours");
    expect(await age(1_440 * minute)).toBe("1 day");
  });

  test("uploads without a start time are last and counted, and none is called the oldest", async () => {
    const dated = (n: number) => upload(`d${n}`, `d${n}`, new Date(NOW - n * 60_000).toISOString());
    const undated = (n: number) => upload(`u${n}`, `u${n}`);
    const of = (count: number, one: (n: number) => string) => Array.from({ length: count }, (_, n) => one(n)).join("");
    const none = await json(uploads(of(130, undated)));
    expect(none.note).toStartWith(
      "These are 100 of the 130 unfinished uploads the server lists, the oldest first; 130 of the 130 have no start time Studio can read, and they come last.",
    );
    const some = await json(uploads(upload("odd", "odd", "yesterday") + of(100, dated)));
    expect(some.note).toStartWith(
      "These are 100 of the 101 unfinished uploads the server lists, the oldest first; 1 of the 101 has no start time Studio can read, and it comes last.",
    );
    expect((some.uploads as { key: string }[]).at(-1)?.key).toBe("d0");
    // The epoch is a start time like any other, and the oldest there is.
    const epoch = await json(uploads(dated(5) + upload("z", "z", "1970-01-01T00:00:00.000Z")));
    expect((epoch.uploads as { key: string }[]).map((one) => one.key)).toEqual(["z", "d5"]);
    expect(epoch.note).toBe(SINCE_START_SOURCE);
    expect((await json(uploads(of(100, dated)))).note).toBe(SINCE_START_SOURCE);
  });

  test("a key the server could not write is pointed out beside the command that would not find its upload", async () => {
    expect((await json(uploads(upload("ctl/x\ufffdy", "u1") + upload("a", "u2")))).note).toBe(
      `1 key(s) hold the replacement character U+FFFD, which a server writes for a character it cannot send: list-parts may not find such an upload. ${SINCE_START_SOURCE}`,
    );
  });

  test("a page of nothing that the server cut is no bucket without uploads", async () => {
    expect((await json(uploads("", true))).note).toStartWith(
      "The server listed 0 unfinished uploads and has more, so an older one may be missing here.",
    );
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
      `These are the oldest 100 of the 130 unfinished uploads the server lists. The console lists up to 500: aws s3api list-multipart-uploads --bucket sales ${SINCE_START_SOURCE}`,
    );
    const cut = await json(uploads(upload("a", "u1", "2026-12-22T12:00:00.000Z"), true));
    expect(cut.note).toBe(
      `The server listed 1 unfinished upload and has more, so an older one may be missing here. The console lists up to 500: aws s3api list-multipart-uploads --bucket sales ${SINCE_START_SOURCE}`,
    );
  });

  test("a bucket without one says so, and a server that lists none loses that part alone", async () => {
    expect(await open(uploads(""))).toEqual({
      id: "uploads",
      label: "Unfinished uploads",
      unavailable:
        "The server lists no unfinished uploads in this bucket. MinIO and Silo list only those started since the server last started: in the console, list-multipart-uploads with a whole key as --prefix finds an older one.",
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
