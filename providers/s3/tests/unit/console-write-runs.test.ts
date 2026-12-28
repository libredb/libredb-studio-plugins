/**
 * What each write command sends, in order, and what it answers, through the served record on a connection that allows
 * writes: the look before every write, the target refused when the look does not find it, the one write, and the
 * sentences that say what can be undone. Each server is a table of answers, held to exactly the requests it lists. What
 * the servers were measured to answer is written beside the answer that repeats it (2026-12-23).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { QueryError } from "../../src/kinds";
import { TransportError } from "../../src/transport-failures";
import { bucketsXml, errorXml, type FakeS3Answer, fakeS3Transport, xmlAnswer } from "../helpers/fake-transport";
import { callContext, fakeTransportSeam, rejection, served, servedProvider } from "../helpers/served";

type Answers = Readonly<Record<string, FakeS3Answer | (() => FakeS3Answer)>>;

const FOLLOW_UP = "encoding-type=url&list-type=2&max-keys=1&prefix=";
const versionsQuery = (key: string) => `GET /b?encoding-type=url&max-keys=1000&prefix=${key}&versions=`;
const head = (headers: Readonly<Record<string, string>> = {}): FakeS3Answer => ({
  status: 200,
  headers: Object.entries({ "content-length": "5", etag: '"e1"', ...headers }),
});
const missing = xmlAnswer(errorXml("NoSuchKey", "The specified key does not exist."), 404);
const done = (headers: Readonly<Record<string, string>> = {}): FakeS3Answer => ({
  status: 204,
  headers: Object.entries(headers),
});
const copied = (headers: Readonly<Record<string, string>> = {}): FakeS3Answer => ({
  status: 200,
  // Silo writes the quotes of the ETag as a reference.
  body: '<?xml version="1.0" encoding="UTF-8"?>\n<CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LastModified>2026-12-23T01:02:03.000Z</LastModified><ETag>&#34;e2&#34;</ETag></CopyObjectResult>',
  headers: Object.entries(headers),
});

/** Runs `text` on a server that answers `answers` and nothing else; `sent` is every request after the open. */
async function run(text: string, answers: Answers, connection: Readonly<Record<string, unknown>> = {}) {
  const fake = fakeS3Transport((request) => {
    const { path, query } = request.target;
    const line = `${request.method} ${path}${query === "" ? "" : `?${query}`}`;
    if (line === "GET /?max-buckets=1000" || line.startsWith("GET /?")) return xmlAnswer(bucketsXml(["b"]));
    const answer = answers[line];
    if (answer === undefined) throw new Error(`no answer for ${line}`);
    return typeof answer === "function" ? answer() : answer;
  });
  const s3 = servedProvider(
    { connection: { writes: "allow", ...connection } },
    served({ openTransport: fakeTransportSeam(fake.createTransport) }),
  );
  await s3.connect();
  const opened = fake.exchanges.length;
  let result: Awaited<ReturnType<typeof s3.query>> | undefined;
  let error: unknown;
  try {
    result = await s3.query(text);
  } catch (caught) {
    error = caught;
  }
  return {
    result,
    error: error as Error | undefined,
    sent: fake.lines().slice(opened),
    requests: fake.exchanges.slice(opened),
    fake,
  };
}

/** The rows and notices of a run that must answer, and what it sent. */
async function answered(text: string, answers: Answers, connection?: Readonly<Record<string, unknown>>) {
  const { result, error, sent, requests } = await run(text, answers, connection);
  if (result === undefined) throw error;
  return { rows: result.rows, notices: (result.warnings ?? []).map(({ message }) => message), sent, requests };
}

/** The sentence of a run that must fail, and what it sent. */
async function failed(text: string, answers: Answers, connection?: Readonly<Record<string, unknown>>) {
  const { result, error, sent } = await run(text, answers, connection);
  if (result !== undefined) throw new Error(`expected ${text} to fail, got ${JSON.stringify(result)}`);
  return { error, message: (error as Error).message, sent };
}

test("a connection that allows writes is the one whose transport sends them, with the headers they carry beside a read's", async () => {
  const { fake } = await run("aws s3 ls", {});
  expect(fake.built.map(({ writeMethods, requestHeaderNames }) => ({ writeMethods, requestHeaderNames }))).toEqual([
    {
      writeMethods: ["PUT", "POST", "DELETE"],
      requestHeaderNames: [
        "range",
        "if-match",
        "if-none-match",
        "x-amz-copy-source",
        "x-amz-checksum-algorithm",
        "x-amz-checksum-sha256",
      ],
    },
  ]);
});

test("a run with less than a second left sends nothing and says that its time is up, a read's and a write's", async () => {
  const fake = fakeS3Transport(() => xmlAnswer(bucketsXml(["b"])));
  const s3 = servedProvider(
    { connection: { writes: "allow" } },
    served({ openTransport: fakeTransportSeam(fake.createTransport) }),
  );
  await s3.connect();
  const opened = fake.exchanges.length;
  const late = "within 0 seconds; nothing was retried.";
  for (const [statement, said] of [
    ["aws s3 ls", `did not answer list buckets ${late}`],
    ["aws s3 rm s3://b/k", `did not answer read object "k" in bucket "b" ${late} Nothing was written.`],
  ] as const) {
    const run = s3.record.console.execute(
      s3.opened().handle,
      { statement, page: { unlimited: true } },
      callContext(999),
    );
    expect(((await rejection(run)) as Error).message).toBe(`The S3 server at http://localhost:9000 ${said}`);
  }
  expect(fake.exchanges.length).toBe(opened);
});

describe("deleting an object by its key", () => {
  const RM = "aws s3 rm 's3://b/a b.csv'";
  const LINES = ["HEAD /b/a%20b.csv", "DELETE /b/a%20b.csv"];

  test("on a bucket with versions: the marker, and the command that takes it away again", async () => {
    const { rows, notices, sent } = await answered(RM, {
      "HEAD /b/a%20b.csv": head({ "x-amz-version-id": "v1" }),
      "DELETE /b/a%20b.csv": done({ "x-amz-delete-marker": "true", "x-amz-version-id": "m1" }),
    });
    expect(sent).toEqual(LINES);
    expect(rows).toEqual([{ Bucket: "b", Key: "a b.csv", VersionId: "m1", DeleteMarker: true }]);
    expect(notices).toEqual([
      "The object is deleted behind a delete marker, and its versions are kept. To bring it back, run aws s3api delete-object --bucket b --key 'a b.csv' --version-id m1.",
    ]);
  });

  test.each<[string, Record<string, string>, Record<string, string>, string | null, string]>([
    [
      // Silo answers so too for the version null of a suspended bucket, and keeps the versions under it.
      "with no version and no marker named: gone for good unless the bucket keeps versions",
      {},
      {},
      null,
      "The object is deleted, for good unless the bucket keeps versions: the server named no delete marker. aws s3api list-object-versions shows what is left there, where the server lists versions.",
    ],
    [
      "on a suspended bucket whose object was the version null: gone for good",
      { "x-amz-version-id": "null" },
      { "x-amz-delete-marker": "true", "x-amz-version-id": "null" },
      "null",
      "The object is deleted for good: versioning is suspended on this bucket, and the delete marker replaced the version S3 calls null, which the object was. Versions written while versioning was on are kept.",
    ],
    [
      "on a suspended bucket whose object was written before it was suspended: kept, and a version null under it is not",
      { "x-amz-version-id": "v1" },
      { "x-amz-delete-marker": "true", "x-amz-version-id": "null" },
      "null",
      "The object is deleted behind a delete marker, and its versions that have an id are kept. Versioning is suspended on this bucket, so the marker replaced its version null for good, if it had one. To bring the object back, run aws s3api delete-object --bucket b --key 'a b.csv' --version-id null, unless it has been written again since: the command would delete that.",
    ],
    [
      "with a version id in the answer and no marker named: the id alone makes no marker",
      { "x-amz-version-id": "v1" },
      { "x-amz-version-id": "v9" },
      null,
      'The object is deleted. The server named no delete marker, although the object had version "v1": aws s3api list-object-versions shows what is left of it, where the server lists versions.',
    ],
    [
      "with a version and no marker named: the answer says where to look",
      { "x-amz-version-id": "v1" },
      {},
      null,
      'The object is deleted. The server named no delete marker, although the object had version "v1": aws s3api list-object-versions shows what is left of it, where the server lists versions.',
    ],
  ])("%s", async (_, there, answer, marker, notice) => {
    const { rows, notices, sent } = await answered(RM, {
      "HEAD /b/a%20b.csv": head(there),
      "DELETE /b/a%20b.csv": done(answer),
    });
    expect(sent).toEqual(LINES);
    expect(rows).toEqual([{ Bucket: "b", Key: "a b.csv", VersionId: marker, DeleteMarker: marker !== null }]);
    expect(notices).toEqual([notice]);
  });

  test("an object that is not there is refused, and no delete is sent: every server answers such a delete with 204", async () => {
    const { message, sent } = await failed("aws s3 rm s3://b/gone", {
      "HEAD /b/gone": { status: 404 },
      "GET /b/gone": missing,
    });
    expect(sent).toEqual(["HEAD /b/gone", "GET /b/gone"]);
    expect(message).toBe('The server has no object "gone" in bucket "b". Nothing was written.');
  });
});

describe("deleting one version", () => {
  const command = (version: string) => `aws s3api delete-object --bucket b --key k --version-id ${version}`;
  const listing = (entries: string, truncated = false) =>
    xmlAnswer(
      `<ListVersionsResult><IsTruncated>${truncated}</IsTruncated><EncodingType>url</EncodingType>${entries}</ListVersionsResult>`,
    );
  const entry = (name: "Version" | "DeleteMarker", key: string, id: string) =>
    `<${name}><Key>${key}</Key><VersionId>${id}</VersionId><IsLatest>true</IsLatest><LastModified>2026-12-23T01:02:03.000Z</LastModified>${name === "Version" ? "<Size>1</Size>" : ""}</${name}>`;

  test("a version that is there is deleted for good", async () => {
    const { rows, notices, sent } = await answered(command("v1"), {
      "HEAD /b/k?versionId=v1": head({ "x-amz-version-id": "v1" }),
      "DELETE /b/k?versionId=v1": done({ "x-amz-version-id": "v1" }),
    });
    expect(sent).toEqual(["HEAD /b/k?versionId=v1", "DELETE /b/k?versionId=v1"]);
    expect(rows).toEqual([{ Bucket: "b", Key: "k", VersionId: "v1", DeleteMarker: false }]);
    expect(notices).toEqual([
      "The version is deleted for good. If it was the latest, the version before it is the object now, where there is one and it is no delete marker.",
    ]);
  });

  test("a delete marker by its 405, as RustFS and Silo answer a HEAD of one", async () => {
    const { rows, notices, sent } = await answered(command("m1"), {
      "HEAD /b/k?versionId=m1": {
        status: 405,
        headers: [
          ["x-amz-delete-marker", "true"],
          ["x-minio-error-code", "MethodNotAllowed"],
        ],
      },
      "DELETE /b/k?versionId=m1": done({ "x-amz-delete-marker": "true", "x-amz-version-id": "m1" }),
    });
    expect(sent).toEqual(["HEAD /b/k?versionId=m1", "DELETE /b/k?versionId=m1"]);
    expect(rows).toEqual([{ Bucket: "b", Key: "k", VersionId: "m1", DeleteMarker: true }]);
    expect(notices).toEqual([
      "The delete marker is removed. If it was the latest, the version before it is the object again, where there is one and it is no delete marker.",
    ]);
  });

  test("a 405 that names no delete marker proves none, so nothing is deleted", async () => {
    const { message, sent } = await failed(command("m1"), {
      "HEAD /b/k?versionId=m1": { status: 405 },
      "GET /b/k?versionId=m1": xmlAnswer(errorXml("MethodNotAllowed", "Not allowed."), 405),
    });
    expect(message).toEndWith("Nothing was written.");
    expect(sent.some((line) => line.startsWith("DELETE"))).toBe(false);
  });

  test("a delete marker by the listing, where a HEAD of one answers 404, as Ceph does", async () => {
    const { rows, sent } = await answered(command("m1"), {
      "HEAD /b/k?versionId=m1": { status: 404 },
      "GET /b/k?versionId=m1": missing,
      [versionsQuery("k")]: listing(entry("DeleteMarker", "k", "m1")),
      "DELETE /b/k?versionId=m1": done(),
    });
    expect(sent.at(-1)).toBe("DELETE /b/k?versionId=m1");
    expect(rows).toEqual([{ Bucket: "b", Key: "k", VersionId: "m1", DeleteMarker: true }]);
  });

  test.each<[string, FakeS3Answer, string]>([
    [
      "of this key",
      listing(entry("Version", "k", "v2") + entry("Version", "k2", "v9")),
      'The server has no version "v9" of "k" in bucket "b". Nothing was written.',
    ],
    [
      "in a listing that was cut",
      listing(entry("Version", "k", "v2"), true),
      'The first 1,000 versions the server lists for "k" in bucket "b" hold no version "v9", and it holds more. Nothing was written.',
    ],
  ])("a version that is not there is refused %s: Ceph answers its delete with 204", async (_, versions, sentence) => {
    const { message, sent } = await failed(command("v9"), {
      "HEAD /b/k?versionId=v9": { status: 404 },
      "GET /b/k?versionId=v9": missing,
      [versionsQuery("k")]: versions,
    });
    expect(message).toBe(sentence);
    expect(sent.some((line) => line.startsWith("DELETE"))).toBe(false);
  });

  test("a server that keeps no versions would delete the object as it is now, as Garage does, so it is refused", async () => {
    const { message, sent } = await failed(command("v1"), { "HEAD /b/k?versionId=v1": head() });
    expect(message).toBe(
      'The server named no version when asked for version "v1" of "k" in bucket "b", so it keeps none, and it could take the command for one about the object as it is now. Nothing was written.',
    );
    expect(sent).toEqual(["HEAD /b/k?versionId=v1"]);
  });

  test("an answer about another version is refused", async () => {
    const { message } = await failed(command("v1"), { "HEAD /b/k?versionId=v1": head({ "x-amz-version-id": "v2" }) });
    expect(message).toBe(
      'The server answered with version "v2" when asked for version "v1" of "k" in bucket "b". Nothing was written.',
    );
  });

  test("null on a bucket without versions is the object itself", async () => {
    const { sent } = await answered(command("null"), {
      "HEAD /b/k?versionId=null": head(),
      "DELETE /b/k?versionId=null": done(),
    });
    expect(sent).toEqual(["HEAD /b/k?versionId=null", "DELETE /b/k?versionId=null"]);
  });

  test("a version a retention rule keeps is refused in the server's words", async () => {
    const { message } = await failed(command("v1"), {
      "HEAD /b/k?versionId=v1": head({ "x-amz-version-id": "v1" }),
      "DELETE /b/k?versionId=v1": xmlAnswer(errorXml("AccessDenied", "Object is WORM protected."), 403),
    });
    expect(message).toBe(
      'The server refused to delete "k" in bucket "b": this access key may not do it (s3:DeleteObjectVersion), or a retention rule or a legal hold protects the object. The server said: Object is WORM protected.',
    );
  });
});

describe("copying an object", () => {
  const CP = "aws s3 cp 's3://a/x y+z.csv' s3://b/";
  const TO = "/b/x%20y%2Bz.csv";
  const SOURCE = { "HEAD /a/x%20y%2Bz.csv": head() };

  test("onto a name that holds nothing: the source is sent encoded in its header, and signed", async () => {
    const { rows, notices, sent, requests } = await answered(CP, {
      ...SOURCE,
      [`HEAD ${TO}`]: { status: 404 },
      [`GET ${TO}`]: missing,
      [`PUT ${TO}`]: copied(),
    });
    expect(sent).toEqual(["HEAD /a/x%20y%2Bz.csv", `HEAD ${TO}`, `GET ${TO}`, `PUT ${TO}`]);
    const { request, signing } = requests.at(-1) as (typeof requests)[number];
    expect(request.headers).toEqual({ "x-amz-copy-source": "/a/x%20y%2Bz.csv" });
    expect(signing?.headers.authorization).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-copy-source;x-amz-date,",
    );
    expect(rows).toEqual([
      {
        Source: "s3://a/x y+z.csv",
        SourceVersionId: null,
        Destination: "s3://b/x y+z.csv",
        VersionId: null,
        ETag: "e2",
        LastModified: "2026-12-23T01:02:03.000Z",
      },
    ]);
    expect(notices).toEqual(["The copy is written, and no object was there before it."]);
  });

  /*
   * A key that was deleted answers 404 with the marker named. A copy into a suspended bucket then replaces the version
   * null under the marker, which RustFS and Silo were seen to do, and no look at the key shows it.
   */
  test.each<[string, Record<string, string>, string]>([
    [
      "in a bucket that keeps versions",
      { "x-amz-version-id": "v2" },
      "The copy is written over a delete marker, and the versions under it are kept.",
    ],
    [
      "in a suspended bucket",
      { "x-amz-version-id": "null" },
      "The copy is written over a delete marker. Where versioning is suspended on this bucket, the copy replaced its version null for good, if it had one.",
    ],
    [
      "on a server that names no version for the copy",
      {},
      "The copy is written over a delete marker. Where versioning is suspended on this bucket, the copy replaced its version null for good, if it had one.",
    ],
  ])("over a deleted object %s says so", async (_, answer, notice) => {
    const marker: [string, string][] = [["x-amz-delete-marker", "true"]];
    const { notices } = await answered(CP, {
      ...SOURCE,
      [`HEAD ${TO}`]: { status: 404, headers: marker },
      [`GET ${TO}`]: { ...missing, headers: [...(missing.headers ?? []), ...marker] },
      [`PUT ${TO}`]: copied(answer),
    });
    expect(notices).toEqual([notice]);
  });

  test("into a suspended bucket whose server names no marker says what it may have replaced", async () => {
    const { notices } = await answered(CP, {
      ...SOURCE,
      [`HEAD ${TO}`]: { status: 404 },
      [`GET ${TO}`]: missing,
      [`PUT ${TO}`]: copied({ "x-amz-version-id": "null" }),
    });
    expect(notices).toEqual([
      "The copy is written, and no object was there before it. Where versioning is suspended on this bucket, the copy replaced its version null for good, if it had one.",
    ]);
  });

  test("onto a key the console reads as a local file's address names no command it would refuse", async () => {
    const onto = "/b/file%3A//x";
    const { notices } = await answered("aws s3 cp 's3://a/x y+z.csv' s3://b/file://x", {
      ...SOURCE,
      [`HEAD ${onto}`]: head({ "x-amz-version-id": "v1" }),
      [`PUT ${onto}`]: copied({ "x-amz-version-id": "v2" }),
    });
    expect(notices).toEqual(['The copy is written, and the object it replaced is kept as version "v1".']);
  });

  test.each<[string, Record<string, string>, Record<string, string>, string]>([
    [
      "which had a version",
      { "x-amz-version-id": "v1" },
      { "x-amz-version-id": "v2" },
      `The copy is written, and the object it replaced is kept as version "v1". To bring it back, run aws s3api copy-object --bucket b --key 'x y+z.csv' --copy-source 'b/x y+z.csv?versionId=v1'.`,
    ],
    [
      "which had a version, in a bucket that is suspended now",
      { "x-amz-version-id": "v1" },
      { "x-amz-version-id": "null" },
      `The copy is written, and the object it replaced is kept as version "v1". To bring it back, run aws s3api copy-object --bucket b --key 'x y+z.csv' --copy-source 'b/x y+z.csv?versionId=v1'. Where versioning is suspended on this bucket, the copy replaced its version null for good, if it had one.`,
    ],
    // RustFS and Silo name no version for a copy into a suspended bucket, and Ceph for none at all.
    [
      "which had a version, where the server names none for the copy",
      { "x-amz-version-id": "v1" },
      {},
      `The copy is written, and the object it replaced is kept as version "v1". To bring it back, run aws s3api copy-object --bucket b --key 'x y+z.csv' --copy-source 'b/x y+z.csv?versionId=v1'. Where versioning is suspended on this bucket, the copy replaced its version null for good, if it had one.`,
    ],
    [
      "which was there before versioning, on a server that names it",
      { "x-amz-version-id": "null" },
      { "x-amz-version-id": "v2" },
      `The copy is written, and the object it replaced is kept as version "null". To bring it back, run aws s3api copy-object --bucket b --key 'x y+z.csv' --copy-source 'b/x y+z.csv?versionId=null'.`,
    ],
    // Garage keeps no version and gives every copy an id; Silo, which kept the object, answers in the same way.
    [
      "of no named version, where the copy is given one",
      {},
      { "x-amz-version-id": "v2" },
      "The copy is written, and it replaced the object that was there, which is gone unless the bucket keeps versions.",
    ],
    // Ceph names no version in a copy's answer, so what it kept is not known.
    [
      "whose fate the server does not name",
      {},
      {},
      "The copy is written, and it replaced the object that was there, which is gone unless the bucket keeps versions.",
    ],
    [
      "which was the version null of a suspended bucket",
      { "x-amz-version-id": "null" },
      { "x-amz-version-id": "null" },
      "The copy is written, and it replaced the object that was there, which is gone unless the bucket keeps versions.",
    ],
  ])("over an object %s", async (_, before, answer, notice) => {
    const { notices } = await answered(CP, { ...SOURCE, [`HEAD ${TO}`]: head(before), [`PUT ${TO}`]: copied(answer) });
    expect(notices).toEqual([notice]);
  });

  test("of an older version onto its own key, which brings it back", async () => {
    const { rows, requests } = await answered(
      "aws s3api copy-object --bucket b --key k --copy-source 'b/k?versionId=v+1'",
      {
        "HEAD /b/k?versionId=v%2B1": head({ "x-amz-version-id": "v+1" }),
        "HEAD /b/k": head({ "x-amz-version-id": "v2" }),
        "PUT /b/k": copied({ "x-amz-version-id": "v3" }),
      },
    );
    expect(requests.at(-1)?.request.headers).toEqual({ "x-amz-copy-source": "/b/k?versionId=v%2B1" });
    expect(rows).toMatchObject([{ Source: "s3://b/k", SourceVersionId: "v+1", VersionId: "v3" }]);
  });

  test("a source that is not there, and a destination that cannot be looked at, are refused before the copy", async () => {
    const gone = await failed(CP, {
      "HEAD /a/x%20y%2Bz.csv": { status: 404 },
      "GET /a/x%20y%2Bz.csv": missing,
    });
    expect(gone.message).toBe('The server has no object "x y+z.csv" in bucket "a". Nothing was written.');
    const denied = await failed(CP, {
      ...SOURCE,
      [`HEAD ${TO}`]: { status: 403 },
      [`GET ${TO}`]: xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403),
    });
    expect(denied.message).toEndWith("Nothing was written.");
    const bucket = await failed(CP, {
      ...SOURCE,
      [`HEAD ${TO}`]: { status: 404 },
      [`GET ${TO}`]: xmlAnswer(errorXml("NoSuchBucket", "The specified bucket does not exist."), 404),
    });
    expect(bucket.message).toBe('The server has no bucket "b". Nothing was written.');
    for (const { sent } of [gone, denied, bucket]) expect(sent.some((line) => line.startsWith("PUT"))).toBe(false);
  });

  test("a copy that fails after its 200 is a failure, and one the server lost track of says so", async () => {
    const free = { ...SOURCE, [`HEAD ${TO}`]: { status: 404 }, [`GET ${TO}`]: missing };
    const lost = await failed(CP, { ...free, [`PUT ${TO}`]: xmlAnswer(errorXml("InternalError", "Try again.")) });
    expect(lost.message).toBe(
      'The server refused write the copy "x y+z.csv" in bucket "b": InternalError: Try again. The server may have carried it out all the same: look before you run it again.',
    );
    for (const code of ["ServiceUnavailable", "RequestTimeout"]) {
      const { message } = await failed(CP, { ...free, [`PUT ${TO}`]: xmlAnswer(errorXml(code, "Later.")) });
      expect(message).toEndWith("look before you run it again.");
    }
    const source = await failed(CP, { ...free, [`PUT ${TO}`]: missing });
    expect(source.message).toBe('The server has no object "x y+z.csv" in bucket "a".');
    const page = await failed(CP, { ...free, [`PUT ${TO}`]: { status: 200, body: "<html>" } });
    expect(page.message).toEndWith("look before you run it again.");
  });
});

describe("writing an object's tags", () => {
  const text = `aws s3api put-object-tagging --bucket b --key k --tagging '{"TagSet":[{"Key":"a&b","Value":"<1>\\n"},{"Key":"new","Value":""}]}'`;
  const before = xmlAnswer(
    "<Tagging><TagSet><Tag><Key>a&amp;b</Key><Value>0</Value></Tag><Tag><Key>old</Key><Value>x</Value></Tag></TagSet></Tagging>",
  );

  test("the whole set is replaced, with its checksum, and the answer shows what each tag was", async () => {
    const { rows, notices, sent, requests } = await answered(text, {
      "GET /b/k?tagging=": before,
      "PUT /b/k?tagging=": { status: 200 },
    });
    expect(sent).toEqual(["GET /b/k?tagging=", "PUT /b/k?tagging="]);
    const { request, signing } = requests[1];
    const body =
      '<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet><Tag><Key>a&#38;b</Key><Value>&#60;1&#62;&#10;</Value></Tag><Tag><Key>new</Key><Value></Value></Tag></TagSet></Tagging>';
    expect(new TextDecoder().decode(request.body?.bytes)).toBe(body);
    expect(request.body?.contentType).toBe("application/xml");
    expect(request.headers).toEqual({
      "x-amz-checksum-sha256": createHash("sha256").update(body).digest("base64"),
    });
    expect(signing?.headers["x-amz-content-sha256"]).toBe(createHash("sha256").update(body).digest("hex"));
    expect(signing?.headers.authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-checksum-sha256;x-amz-content-sha256;x-amz-date,",
    );
    expect(rows).toEqual([
      { Key: "a&b", Value: "<1>\n", Previous: "0" },
      { Key: "new", Value: "", Previous: null },
      { Key: "old", Value: null, Previous: "x" },
    ]);
    expect(notices).toEqual([
      "The tag set is written: 2 tags.",
      "1 tag that was not in the command is removed, and shown with no Value.",
    ]);
  });

  test("an empty set removes every tag of the version named, once that version is there", async () => {
    const { rows, notices, sent } = await answered(
      `aws s3api put-object-tagging --bucket b --key k --version-id v1 --tagging '{"TagSet":[]}'`,
      {
        "HEAD /b/k?versionId=v1": head({ "x-amz-version-id": "v1" }),
        "GET /b/k?tagging=&versionId=v1": before,
        "PUT /b/k?tagging=&versionId=v1": { status: 200 },
      },
    );
    expect(sent).toEqual([
      "HEAD /b/k?versionId=v1",
      "GET /b/k?tagging=&versionId=v1",
      "PUT /b/k?tagging=&versionId=v1",
    ]);
    expect(rows).toHaveLength(2);
    expect(notices).toEqual([
      "The object has no tags now.",
      "2 tags that were not in the command are removed, and shown with no Value.",
    ]);
  });

  test("a server that keeps no tags is told by its look, as Garage's 501", async () => {
    const { message, sent } = await failed(text, {
      "GET /b/k?tagging=": xmlAnswer(errorXml("NotImplemented", "Function not implemented"), 501),
    });
    expect(message).toEndWith("Nothing was written.");
    expect(sent).toHaveLength(1);
  });
});

describe("aborting an upload", () => {
  const text = "aws s3api abort-multipart-upload --bucket b --key k --upload-id u1";
  const parts = (truncated: boolean) =>
    xmlAnswer(
      `<ListPartsResult><IsTruncated>${truncated}</IsTruncated><Part><PartNumber>1</PartNumber><Size>5</Size></Part><Part><PartNumber>2</PartNumber><Size>7</Size></Part></ListPartsResult>`,
    );
  const LATE =
    "A part that was still being sent when the upload was aborted may be stored after it: if aws s3api list-parts still answers for this upload, abort it again.";

  test.each([
    [false, "The upload is aborted, and its 2 parts of 12 bytes are deleted."],
    [true, "The upload is aborted, and more than the 2 parts of 12 bytes shown are deleted."],
  ])("its parts are counted first (more than one page: %p)", async (more, notice) => {
    const { rows, notices, sent } = await answered(text, {
      "GET /b/k?max-parts=1000&uploadId=u1": parts(more),
      "DELETE /b/k?uploadId=u1": done(),
    });
    expect(sent).toEqual(["GET /b/k?max-parts=1000&uploadId=u1", "DELETE /b/k?uploadId=u1"]);
    expect(rows).toEqual([{ Bucket: "b", Key: "k", UploadId: "u1", Parts: 2, Bytes: 12 }]);
    expect(notices).toEqual([notice, LATE]);
  });

  test("an upload that is not there is refused: Silo and MinIO answer its abort with 204", async () => {
    const { message, sent } = await failed(text, {
      "GET /b/k?max-parts=1000&uploadId=u1": xmlAnswer(errorXml("NoSuchUpload", "No such upload"), 404),
    });
    expect(message).toStartWith('The server has no unfinished upload "u1" of "k" in bucket "b"');
    expect(message).toEndWith("Nothing was written.");
    expect(sent).toHaveLength(1);
  });
});

describe("making and removing a bucket", () => {
  const absent = {
    "HEAD /n": { status: 404 },
    [`GET /n?${FOLLOW_UP}`]: xmlAnswer(errorXml("NoSuchBucket", "The specified bucket does not exist."), 404),
  };

  test("mb looks, then makes it with no body in the region S3 takes unnamed", async () => {
    const { rows, notices, requests, sent } = await answered("aws s3 mb s3://n", {
      ...absent,
      "PUT /n": { status: 200 },
    });
    expect(sent).toEqual(["HEAD /n", `GET /n?${FOLLOW_UP}`, "PUT /n"]);
    expect(requests.at(-1)?.request.body).toBeUndefined();
    expect(rows).toEqual([{ Bucket: "n", Region: "us-east-1" }]);
    expect(notices).toEqual(["The bucket is made."]);
  });

  test("mb names any other region", async () => {
    const { requests } = await answered(
      "aws s3 mb s3://n",
      { ...absent, "PUT /n": { status: 200 } },
      { region: "eu-west-3" },
    );
    expect(new TextDecoder().decode(requests.at(-1)?.request.body?.bytes)).toBe(
      '<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>eu-west-3</LocationConstraint></CreateBucketConfiguration>',
    );
  });

  test("a bucket that is there is refused: RustFS and Ceph answer a second create of it with 200", async () => {
    const { message, sent } = await failed("aws s3 mb s3://n", { "HEAD /n": { status: 200 } });
    expect(message).toBe('The server already has bucket "n". Nothing was written.');
    expect(sent).toEqual(["HEAD /n"]);
  });

  test("a server that read another bucket from the host name says nothing of this one, so none is made", async () => {
    const { sent } = await failed("aws s3 mb s3://n", {
      "HEAD /n": { status: 404 },
      [`GET /n?${FOLLOW_UP}`]: xmlAnswer(
        "<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message><BucketName>s3</BucketName></Error>",
        404,
      ),
    });
    expect(sent).toEqual(["HEAD /n", `GET /n?${FOLLOW_UP}`]);
  });

  test("a bucket the key may not look at is refused", async () => {
    const { message, sent } = await failed("aws s3 mb s3://n", {
      "HEAD /n": { status: 403 },
      [`GET /n?${FOLLOW_UP}`]: xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403),
    });
    expect(message).toEndWith("Nothing was written.");
    expect(sent).toHaveLength(2);
  });

  test("rb removes an empty bucket, and says what keeps one that is not", async () => {
    const gone = await answered("aws s3 rb s3://n", { "HEAD /n": { status: 200 }, "DELETE /n": done() });
    expect(gone.rows).toEqual([{ Bucket: "n" }]);
    expect(gone.notices).toEqual(["The bucket is deleted, with any unfinished upload it held."]);
    const kept = await failed("aws s3 rb s3://n", {
      "HEAD /n": { status: 200 },
      "DELETE /n": xmlAnswer(errorXml("BucketNotEmpty", "The bucket you tried to delete is not empty"), 409),
    });
    expect(kept.message).toBe(
      'Bucket "n" is not empty, so nothing was deleted: aws s3 ls lists its objects, and aws s3api list-object-versions the older versions and delete markers that keep a bucket too.',
    );
    const missingBucket = await failed("aws s3 rb s3://n", absent);
    expect(missingBucket.message).toBe('The server has no bucket "n". Nothing was written.');
  });
});

describe("a write whose answer did not come", () => {
  const LOOK = "The server may have carried it out all the same: look before you run it again.";
  const rb = async (answer: FakeS3Answer | (() => FakeS3Answer)) =>
    (await failed("aws s3 rb s3://n", { "HEAD /n": { status: 200 }, "DELETE /n": answer })).message;
  const cut =
    (kind: ConstructorParameters<typeof TransportError>[0], detail = {}) =>
    () => {
      throw new TransportError(kind, "The connection was reset", detail);
    };

  test("says that the server may have carried it out", async () => {
    expect(await rb(cut("network"))).toEndWith(`The connection was reset. ${LOOK}`);
    expect(await rb(cut("timeout"))).toEndWith(LOOK);
    // The look before it went over the same transport, so a TLS failure here is mostly of the answer, not the handshake.
    expect(await rb(cut("tls"))).toEndWith(LOOK);
    expect(await rb({ status: 502, body: "<html>" })).toEndWith(LOOK);
    expect(await rb(xmlAnswer(errorXml("InternalError", "We failed."), 500))).toEndWith(LOOK);
    expect(await rb({ status: 200, body: "<html>" })).toEndWith(LOOK);
  });

  test("says nothing of the kind where it was refused or never reached the server", async () => {
    for (const answer of [
      cut("redirect", { redirect: { status: 307, headers: [], headersTruncated: false } }),
      xmlAnswer(errorXml("SlowDown", "Reduce your request rate."), 503),
      xmlAnswer(errorXml("NotImplemented", "Not here."), 501),
      xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403),
    ])
      expect(await rb(answer)).not.toContain("carried it out");
  });
});

describe("a success that holds a document", () => {
  const TAGS = `aws s3api put-object-tagging --bucket b --key k --tagging '{"TagSet":[]}'`;
  const NO_TAGS = xmlAnswer("<Tagging><TagSet></TagSet></Tagging>");

  test("an error document is the failure it names", async () => {
    const refused = xmlAnswer(errorXml("AccessDenied", "Access Denied."));
    const deleted = await failed("aws s3 rm s3://b/k", { "HEAD /b/k": head(), "DELETE /b/k": refused });
    expect(deleted.message).toBe(
      'The server refused to delete "k" in bucket "b": this access key may not do it (s3:DeleteObject), or a retention rule or a legal hold protects the object. The server said: Access Denied.',
    );
    const tagged = await failed(TAGS, { "GET /b/k?tagging=": NO_TAGS, "PUT /b/k?tagging=": refused });
    expect(tagged.message).toContain("Access Denied.");
  });

  test("a web page is no answer of an S3 server, so what became of the write is not known", async () => {
    for (const page of ["<html><body>Sign in</body></html>", "<HTML></HTML>"]) {
      const { message } = await failed("aws s3 rm s3://b/k", {
        "HEAD /b/k": head(),
        "DELETE /b/k": { status: 200, body: page },
      });
      expect(message).toEndWith("look before you run it again.");
    }
  });

  test("any other document changes nothing: a write asks for none", async () => {
    const { notices } = await answered(TAGS, {
      "GET /b/k?tagging=": NO_TAGS,
      "PUT /b/k?tagging=": xmlAnswer("<PutObjectTaggingResult/>"),
    });
    expect(notices).toEqual(["The object has no tags now."]);
  });
});

test("an unsigned connection's refused write says to fill in the keys", async () => {
  const { message, error } = await failed(
    "aws s3 rb s3://n",
    { "HEAD /n": { status: 200 }, "DELETE /n": xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403) },
    { user: "", password: "" },
  );
  expect(message).toBe(
    'An unsigned request may not delete bucket "n" (s3:DeleteBucket): fill in Access key ID and Secret access key.',
  );
  expect(error).toBeInstanceOf(QueryError);
});

test("a bucket made in the console is in the tree's next listing, although a count kept the list before it", async () => {
  let names = ["b"];
  const fake = fakeS3Transport((request) => {
    if (request.target.path === "/") return xmlAnswer(bucketsXml(names));
    if (request.method !== "PUT")
      return request.method === "HEAD"
        ? { status: 404 }
        : xmlAnswer(errorXml("NoSuchBucket", "The specified bucket does not exist."), 404);
    names = ["b", "n"];
    return { status: 200 };
  });
  const s3 = servedProvider(
    { connection: { writes: "allow" } },
    served({ openTransport: fakeTransportSeam(fake.createTransport) }),
  );
  await s3.connect();
  await s3.countObjects([]);
  await s3.query("aws s3 mb s3://n");
  expect((await s3.listObjects([], "bucket")).map(({ name }) => name)).toEqual(["b", "n"]);
  await rejection(s3.query("aws s3 mb"));
});
