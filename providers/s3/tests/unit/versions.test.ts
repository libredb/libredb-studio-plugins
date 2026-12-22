/**
 * The versions of one object: a version id signed into each object read, the refusals a version id adds, the preview of
 * one version, and the Versions part of the object Source document. The servers' answers here have the shapes the
 * fixture servers gave: MinIO, Silo and RustFS answer NoSuchVersion for a version they do not hold, Ceph NoSuchKey.
 */
import { describe, expect, test } from "bun:test";
import type { ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { parseS3Command, type ParsedS3Command } from "../../src/console/commands";
import { executeS3Command } from "../../src/console/execute";
import { s3RowActionQuery } from "../../src/console/generators";
import { QueryError } from "../../src/kinds";
import { readS3ObjectSource, type S3PreviewParts } from "../../src/objects";
import { errorXml, type FakeS3Answer, type FakeS3Handler, fakeS3Surface, xmlAnswer } from "../helpers/fake-transport";

const CALL = { signal: new AbortController().signal, deadline: Date.now() + 60_000 };
const NO_PREVIEW: S3PreviewParts = async () => [];
const BODY = "state three\n";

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

function json(part: ObjectSourcePart): Record<string, unknown> {
  if (!("text" in part)) throw new Error(`part ${part.id} is unavailable: ${part.unavailable}`);
  return JSON.parse(part.text) as Record<string, unknown>;
}

const head = (versionId?: string): FakeS3Answer => ({
  status: 200,
  headers: [
    ["content-length", String(BODY.length)],
    ["etag", '"e3"'],
    ...(versionId === undefined ? [] : [["x-amz-version-id", versionId] as const]),
  ],
  contentType: "text/plain",
});

const version = (key: string, id: string, at: string, latest = false): string =>
  `<Version><Key>${key}</Key><VersionId>${id}</VersionId><IsLatest>${latest}</IsLatest><LastModified>${at}</LastModified><ETag>"${id}e"</ETag><Size>12</Size><StorageClass>STANDARD</StorageClass></Version>`;
/** With the empty ETag, the size of 0 and the storage class MinIO writes on a delete marker, which RustFS and Ceph leave out. */
const marker = (key: string, id: string, at: string, latest = false): string =>
  `<DeleteMarker><IsLatest>${latest}</IsLatest><Key>${key}</Key><LastModified>${at}</LastModified><ETag></ETag><Size>0</Size><StorageClass>STANDARD</StorageClass><VersionId>${id}</VersionId></DeleteMarker>`;
const listing = (entries: string, truncated = false): FakeS3Answer =>
  xmlAnswer(`<ListVersionsResult><IsTruncated>${truncated}</IsTruncated>${entries}</ListVersionsResult>`);

const source = (handler: FakeS3Handler, key = "state") => {
  const { surface, fake } = fakeS3Surface(handler);
  return { fake, document: readS3ObjectSource(surface, [`sales/${key}`], "object", undefined, CALL, NO_PREVIEW) };
};

describe("--version-id on the object reads", () => {
  test("is taken by head-object, get-object-tagging and preview, and by nothing else", () => {
    expect(parsed("aws s3api head-object --bucket b --key k --version-id v1").command).toEqual({
      kind: "head-object",
      bucket: "b",
      key: "k",
      versionId: "v1",
    });
    expect(parsed("aws s3api get-object-tagging --bucket b --key k --version-id null").command).toEqual({
      kind: "get-object-tagging",
      bucket: "b",
      key: "k",
      versionId: "null",
    });
    expect(parsed("preview s3://b/k --version-id v1").command).toMatchObject({ kind: "preview", versionId: "v1" });
    expect(parsed("preview s3://b/k").command).not.toHaveProperty("versionId");
    expect(refused("aws s3api head-bucket --bucket b --version-id v1")).toContain("takes no option --version-id");
  });

  test("an empty id and one past 1,024 bytes are refused before any request", () => {
    for (const command of ["aws s3api head-object --bucket b --key k", "preview s3://b/k"]) {
      expect(refused(`${command} --version-id ''`)).toBe(
        "--version-id takes the id list-object-versions shows under VersionId, or null for the version written before versioning.",
      );
      expect(refused(`${command} --version-id ${"v".repeat(1_025)}`)).toBe(
        "--version-id is longer than 1,024 bytes, the longest version id S3 gives.",
      );
    }
  });

  test("a version id is encoded in the query of the HEAD, its follow-up, the tags and the range", async () => {
    const { surface, fake } = fakeS3Surface((request) => {
      if (request.method === "HEAD") return head("a/b+c=");
      if (request.target.query.startsWith("tagging=")) return xmlAnswer("<Tagging><TagSet/></Tagging>");
      return {
        status: 206,
        body: BODY,
        headers: [
          ["content-range", `bytes 0-${BODY.length - 1}/${BODY.length}`],
          ["etag", '"e3"'],
        ],
      };
    });
    const context = { call: CALL, now: Date.now };
    await executeS3Command(surface, parsed("aws s3api head-object --bucket b --key k --version-id a/b+c="), context);
    await executeS3Command(
      surface,
      parsed("aws s3api get-object-tagging --bucket b --key k --version-id a/b+c="),
      context,
    );
    const shown = await executeS3Command(surface, parsed("preview s3://b/k --version-id a/b+c="), context);
    expect(shown).toMatchObject({ kind: "preview" });
    expect(fake.lines()).toEqual([
      "HEAD /b/k?versionId=a%2Fb%2Bc%3D",
      "GET /b/k?tagging=&versionId=a%2Fb%2Bc%3D",
      "HEAD /b/k?versionId=a%2Fb%2Bc%3D",
      "GET /b/k?versionId=a%2Fb%2Bc%3D",
    ]);

    const followed = fakeS3Surface((request) =>
      request.method === "HEAD" ? { status: 404 } : xmlAnswer(errorXml("NoSuchVersion", "no"), 404),
    );
    await executeS3Command(followed.surface, parsed("preview s3://b/k --version-id v9"), context).catch(() => {});
    expect(followed.fake.lines()).toEqual(["HEAD /b/k?versionId=v9", "GET /b/k?versionId=v9"]);
  });

  test("a server that ignores the version id never has its object shown as that version", async () => {
    // Garage keeps no versions and answers a HEAD with a version id as it answers one without.
    const run = (text: string) => {
      const { surface, fake } = fakeS3Surface(() => head());
      const context = { call: CALL, now: Date.now };
      return { fake, outcome: executeS3Command(surface, parsed(text), context) };
    };
    for (const text of [
      "preview s3://sales/state --version-id v3",
      "aws s3api head-object --bucket sales --key state --version-id v3",
    ]) {
      const { fake, outcome } = run(text);
      await expect(outcome).rejects.toThrow(
        new QueryError(
          'The server named no version when asked for version "v3" of "state" in bucket "sales", so it keeps none and what it sent is the object as it is now: run the command without --version-id.',
        ),
      );
      expect(fake.lines()).toEqual(["HEAD /sales/state?versionId=v3"]);
    }
    // The version written before versioning is the object of a server that keeps none.
    await expect(
      run("aws s3api head-object --bucket sales --key state --version-id null").outcome,
    ).resolves.toMatchObject({ kind: "object-head" });
  });

  test("a version that cannot be read has a sentence of its own, by what the server said", async () => {
    const sentence = async (answers: readonly [FakeS3Answer, FakeS3Answer]): Promise<string> => {
      const { surface } = fakeS3Surface((request) => answers[request.method === "HEAD" ? 0 : 1]);
      const failure = await executeS3Command(surface, parsed("preview s3://b/k --version-id v9"), {
        call: CALL,
        now: Date.now,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(QueryError);
      return (failure as Error).message;
    };
    const code = (status: number, name: string): FakeS3Answer => xmlAnswer(errorXml(name, "m"), status);
    expect(await sentence([{ status: 404 }, code(404, "NoSuchVersion")])).toBe(
      'The server has no version "v9" of "k" in bucket "b".',
    );
    expect(await sentence([{ status: 404 }, code(404, "NoSuchKey")])).toBe(
      'The server has no version "v9" of "k" in bucket "b" to read: there is none, or it is a delete marker.',
    );
    expect(
      await sentence([{ status: 405, headers: [["x-amz-delete-marker", "true"]] }, code(405, "MethodNotAllowed")]),
    ).toBe('Version "v9" of "k" in bucket "b" is a delete marker, so it holds nothing to read.');
    expect(await sentence([{ status: 400 }, code(400, "InvalidArgument")])).toBe(
      'The server refuses the version id "v9": it is not one it gave out.',
    );
  });
});

describe("the Versions part of an object's Source", () => {
  test("holds the versions and delete markers of exactly that key, the latest first and then by date", async () => {
    const { fake, document } = source((request) =>
      request.method === "HEAD"
        ? head("v3")
        : // RustFS lists every delete marker before the versions, whatever their dates.
          listing(
            marker("state", "m2", "2026-12-02T00:00:00.000Z") +
              version("state", "v3", "2026-12-03T00:00:00.000Z", true) +
              version("state", "v1", "2026-12-01T00:00:00.000Z") +
              version("state.backup", "b1", "2026-12-04T00:00:00.000Z", true),
          ),
    );
    const { parts } = await document;
    expect(fake.lines()).toEqual([
      "HEAD /sales/state",
      "GET /sales?encoding-type=url&max-keys=101&prefix=state&versions=",
    ]);
    expect(parts.map(({ id, label }) => [id, label])).toEqual([
      ["metadata", "Metadata"],
      ["versions", "Versions"],
    ]);
    expect(json(parts[1])).toEqual({
      bucket: "sales",
      key: "state",
      read_one_with: "preview s3://sales/state --version-id VERSION_ID",
      versions: [
        {
          version_id: "v3",
          latest: true,
          delete_marker: false,
          last_modified: "2026-12-03T00:00:00.000Z",
          size_bytes: 12,
          etag: "v3e",
          storage_class: "STANDARD",
        },
        {
          version_id: "m2",
          latest: false,
          delete_marker: true,
          last_modified: "2026-12-02T00:00:00.000Z",
          size_bytes: null,
          etag: null,
          storage_class: null,
        },
        {
          version_id: "v1",
          latest: false,
          delete_marker: false,
          last_modified: "2026-12-01T00:00:00.000Z",
          size_bytes: 12,
          etag: "v1e",
          storage_class: "STANDARD",
        },
      ],
    });
  });

  test("a deleted object keeps its sentence, and its versions stand beside it", async () => {
    const { document } = source((request) =>
      request.method === "HEAD"
        ? {
            status: 404,
            headers: [
              ["x-minio-error-code", "NoSuchKey"],
              ["x-amz-delete-marker", "true"],
            ],
          }
        : listing(marker("state", "m2", "2026-12-02T00:00:00Z", true) + version("state", "v1", "2026-12-01T00:00:00Z")),
    );
    const { parts } = await document;
    expect(parts[0]).toEqual({
      id: "metadata",
      label: "Metadata",
      unavailable: 'The latest version of "state" in bucket "sales" is a delete marker: the object was deleted.',
    });
    expect((json(parts[1]).versions as { version_id: string }[]).map((one) => one.version_id)).toEqual(["m2", "v1"]);
  });

  test("an object whose HEAD names no version, and one that is only missing, send no listing", async () => {
    const never = source(() => head());
    expect((await never.document).parts.map((part) => part.id)).toEqual(["metadata"]);
    expect(never.fake.lines()).toEqual(["HEAD /sales/state"]);
    const missing = source(() => ({ status: 404, headers: [["x-minio-error-code", "NoSuchKey"]] }));
    expect((await missing.document).parts.map((part) => part.id)).toEqual(["metadata"]);
    expect(missing.fake.lines()).toEqual(["HEAD /sales/state"]);
  });

  test("an object written before versioning, whose HEAD names the version null, has the part", async () => {
    const { document } = source((request) =>
      request.method === "HEAD" ? head("null") : listing(version("state", "null", "2026-12-01T00:00:00.000Z", true)),
    );
    expect(json((await document).parts[1])).toMatchObject({ versions: [{ version_id: "null", latest: true }] });
  });

  test("past 100 versions the newest 100 are shown, with a note; at 100 there is none", async () => {
    const many = (count: number): string =>
      Array.from({ length: count }, (_, index) =>
        version("state", `v${index}`, new Date(Date.UTC(2026, 11, 1) - index * 1000).toISOString(), index === 0),
      ).join("");
    const answering = (count: number): FakeS3Handler => {
      return (request) => (request.method === "HEAD" ? head("v0") : listing(many(count), count > 100));
    };
    const cut = json((await source(answering(101)).document).parts[1]);
    expect(cut.versions).toHaveLength(100);
    expect(cut.note).toBe(
      "These are the newest 100 versions. The console lists up to 500: aws s3api list-object-versions --bucket sales --prefix state",
    );
    const whole = json((await source(answering(100)).document).parts[1]);
    expect(whole.versions).toHaveLength(100);
    expect(whole).not.toHaveProperty("note");
  });

  test("a refused listing is the part's sentence, and the rest of the page stands", async () => {
    const { document } = source((request) =>
      request.method === "HEAD" ? head("v1") : xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403),
    );
    const { parts } = await document;
    expect(json(parts[0])).toMatchObject({ key: "state" });
    expect(parts[1]).toMatchObject({ id: "versions", label: "Versions" });
    expect("unavailable" in parts[1] && parts[1].unavailable).toContain("(s3:ListBucketVersions)");
  });

  test("a key no command line spells is shown without a command", async () => {
    const { document } = source(
      (request) =>
        request.method === "HEAD" ? head("v1") : listing(version("a&#13;b", "v1", "2026-12-01T00:00:00Z", true)),
      "a\rb",
    );
    const part = json((await document).parts[1]);
    expect(part).not.toHaveProperty("read_one_with");
    expect(part.versions).toHaveLength(1);
  });
});

describe("the Versions row action of an object", () => {
  test("writes the listing of its versions, which the console accepts", () => {
    const text = s3RowActionQuery(["sales/2026/a b.csv"], "versions");
    expect(text).toBe("aws s3api list-object-versions --bucket sales --prefix '2026/a b.csv'");
    expect(parsed(text as string).command).toMatchObject({ kind: "list-object-versions", prefix: "2026/a b.csv" });
  });

  test("writes a note for a key no command line spells, and for one the AWS CLI reads from a file", () => {
    expect(s3RowActionQuery(["sales/a\rb"], "versions")).toStartWith("# This key holds a carriage return");
    expect(s3RowActionQuery(["sales/file://x"], "versions")).toBe(
      "# This key begins as a local file's address, which the AWS CLI reads as a value: open it from the Keys panel.",
    );
    expect(() => s3RowActionQuery(["sales/a"], "nothing")).toThrow("declares no row action");
  });
});
