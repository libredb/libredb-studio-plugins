/**
 * The S3 object model: two kinds, no container level, counts and bucket rows from one
 * ListBuckets (none on a pinned connection), the bucket Source document with its creation date from a ListBuckets of
 * its own and its settings read side by side, a refused read in its own part, and the object Source document: the
 * address checks first, then HeadObject, tags only when the HEAD
 * counts some, and the preview parts before the Metadata part. Every object call reads metadata alone, with GET and
 * HEAD: an object's body is read only by the preview parts the provider supplies.
 */
import { describe, expect, test } from "bun:test";
import type { ObjectSourceDocument, ObjectSourcePart } from "@libredb/provider-sdk/calls";
import type { S3CallOptions, S3Surface } from "../../src/client";
import { S3_ERROR_SENTENCES, toProviderError } from "../../src/errors";
import type { ObjectHead } from "../../src/headers";
import { ConnectionError, QueryCancelledError, QueryError, TimeoutError } from "../../src/kinds";
import {
  countS3Objects,
  describeS3Object,
  describeS3Objects,
  listS3Objects,
  readS3ObjectSource,
  requireS3Root,
  S3_OBJECTS_LISTED_ELSEWHERE,
  type S3PreviewParts,
} from "../../src/objects";
import { TransportError } from "../../src/transport-failures";
import {
  bucketsXml,
  errorXml,
  type FakeS3Answer,
  type FakeS3Handler,
  fakeS3Surface,
  xmlAnswer,
} from "../helpers/fake-transport";

const CALL = { signal: new AbortController().signal, deadline: Date.now() + 60_000 };
const NO_REQUEST: FakeS3Handler = () => {
  throw new Error("no request may be sent");
};

const NO_PREVIEW: S3PreviewParts = async () => [];

function json(part: ObjectSourcePart): unknown {
  if (!("text" in part)) throw new Error(`part ${part.id} is unavailable: ${part.unavailable}`);
  return JSON.parse(part.text);
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(QueryError);
  return (error as Error).message;
}

describe("the tree", () => {
  test("no container level", () => {
    expect(() => requireS3Root([])).not.toThrow();
    expect(() => requireS3Root(["x"])).toThrow('An S3 connection has no container level; received ["x"]');
  });

  test("objects are listed elsewhere, and an unknown kind is refused", async () => {
    const { surface } = fakeS3Surface(NO_REQUEST);
    expect(await refusal(listS3Objects(surface, "object", CALL))).toBe(S3_OBJECTS_LISTED_ELSEWHERE);
    expect(await refusal(listS3Objects(surface, "table", CALL))).toBe('S3 declares no object kind "table"');
  });

  test("pinned: one bucket counted and listed with no request", async () => {
    const { surface, fake } = fakeS3Surface(NO_REQUEST, { database: "sales" });
    expect(await countS3Objects(surface, CALL)).toEqual({ bucket: { count: 1 } });
    expect(await listS3Objects(surface, "bucket", CALL)).toEqual([{ path: ["sales"], name: "sales", kind: "bucket" }]);
    expect(fake.exchanges).toHaveLength(0);
  });

  // Studio draws a row's status as a warning, so a bucket's creation date is never one.
  test("unpinned: one ListBuckets each, and a bucket with a creation date has no status", async () => {
    const { surface, fake } = fakeS3Surface(() => xmlAnswer(bucketsXml(["sales", "archive"])));
    expect(await countS3Objects(surface, CALL)).toEqual({ bucket: { count: 2 } });
    expect(await listS3Objects(surface, "bucket", CALL)).toEqual([
      { path: ["archive"], name: "archive", kind: "bucket" },
      { path: ["sales"], name: "sales", kind: "bucket" },
    ]);
    expect(fake.lines()).toEqual(["GET /?max-buckets=10000", "GET /?max-buckets=10000"]);
  });

  test("a truncated list is a sample; a refused list is unavailable; another failure throws", async () => {
    const truncated = fakeS3Surface(() => xmlAnswer(bucketsXml(["a"], { continuationToken: "t" })));
    expect(await countS3Objects(truncated.surface, CALL)).toEqual({
      bucket: { count: 1, sampledFrom: "the first 10,000 buckets this key may list" },
    });
    const refused = fakeS3Surface(() => xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403));
    expect(await countS3Objects(refused.surface, CALL)).toEqual({
      bucket: {
        unavailable:
          "This access key may not list buckets (s3:ListAllMyBuckets). The server answers the same way for a bucket that does not exist. A key limited to some buckets works with one of them under Bucket.",
      },
    });
    const failing = fakeS3Surface(() => xmlAnswer(errorXml("InternalError", "boom"), 500));
    expect(await refusal(countS3Objects(failing.surface, CALL))).toBe(
      "The server failed while answering list buckets (InternalError). boom",
    );
  });

  test("a refused bucket listing fails the tree's listing with its sentence", async () => {
    const refused = fakeS3Surface(() => xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403));
    expect(await refusal(listS3Objects(refused.surface, "bucket", CALL))).toBe(
      "This access key may not list buckets (s3:ListAllMyBuckets). The server answers the same way for a bucket that does not exist. A key limited to some buckets works with one of them under Bucket.",
    );
  });

  test("describe answers no columns and no details, with no request", () => {
    expect(describeS3Object(["sales"], "bucket")).toEqual({
      path: ["sales"],
      columns: [],
      indexes: [],
      foreignKeys: [],
    });
    expect(describeS3Object(["sales/a.csv"], "object")).toEqual({
      path: ["sales/a.csv"],
      columns: [],
      indexes: [],
      foreignKeys: [],
    });
    expect(describeS3Objects("bucket")).toEqual({ details: [] });
    expect(() => describeS3Object(["a", "b"], "bucket")).toThrow('An S3 "bucket" path is [name], received ["a","b"]');
  });
});

describe("the bucket Source document", () => {
  const LIST = "max-buckets=10000";
  const DENIED = xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403);
  const none = (code: string, status = 404): FakeS3Answer => xmlAnswer(errorXml(code, ""), status);
  /** A bucket with none of the settings, as RustFS answers it. */
  const PLAIN: Readonly<Record<string, FakeS3Answer>> = {
    [LIST]: xmlAnswer(bucketsXml(["archive", "sales"])),
    "location=": xmlAnswer("<LocationConstraint>eu-west-1</LocationConstraint>"),
    "versioning=": xmlAnswer("<VersioningConfiguration/>"),
    "policy=": none("NoSuchBucketPolicy"),
    "lifecycle=": none("NoSuchLifecycleConfiguration"),
    "cors=": none("NoSuchCORSConfiguration"),
    "encryption=": none("ServerSideEncryptionConfigurationNotFoundError", 400),
    "object-lock=": none("ObjectLockConfigurationNotFoundError"),
    "publicAccessBlock=": none("NoSuchPublicAccessBlockConfiguration", 500),
    "tagging=": none("NoSuchTagSet"),
    "max-uploads=1000&prefix=&uploads=": xmlAnswer("<ListMultipartUploadsResult/>"),
  };
  /** The same bucket with some answers replaced; a function decides one when it is asked. */
  const answering =
    (own: Readonly<Record<string, FakeS3Answer | (() => FakeS3Answer | Promise<FakeS3Answer>)>> = {}): FakeS3Handler =>
    (request) => {
      const { query } = request.target;
      const answer = own[query] ?? PLAIN[query];
      if (answer === undefined) throw new Error(`unexpected ${request.target.path}?${query}`);
      return typeof answer === "function" ? answer() : answer;
    };
  const partOf = (document: ObjectSourceDocument, id: string): ObjectSourcePart => {
    const part = document.parts.find((one) => one.id === id);
    if (part === undefined) throw new Error(`no part ${id}`);
    return part;
  };
  const open = (surface: S3Surface, call: S3CallOptions = CALL): Promise<ObjectSourceDocument> =>
    readS3ObjectSource(surface, ["sales"], "bucket", undefined, call, NO_PREVIEW, Date.now);
  const NEVER = (): Promise<never> => new Promise<never>(() => {});

  test("seven parts over eleven reads; a setting the bucket does not have is a statement", async () => {
    const { surface, fake } = fakeS3Surface(answering());
    const document = await open(surface);
    expect(document.parts.map((part) => [part.id, part.label])).toEqual([
      ["overview", "Overview"],
      ["policy", "Policy"],
      ["lifecycle", "Lifecycle"],
      ["cors", "CORS"],
      ["protection", "Protection"],
      ["tags", "Tags"],
      ["uploads", "Unfinished uploads"],
    ]);
    expect(json(document.parts[0])).toEqual({
      bucket: "sales",
      endpoint: "http://localhost:9000",
      signing_region: "us-east-1",
      pinned: false,
      created: "2026-10-09T13:13:17.442Z",
      location: "eu-west-1",
      location_note: "Requests to this bucket are signed for us-east-1; the bucket reports eu-west-1.",
      versioning: "never enabled",
      mfa_delete: null,
    });
    const statement = (id: string, label: string, unavailable: string) => ({ id, label, unavailable, statement: true });
    expect(partOf(document, "policy")).toEqual(statement("policy", "Policy", "This bucket has no policy."));
    expect(partOf(document, "lifecycle")).toEqual(
      statement("lifecycle", "Lifecycle", "This bucket has no lifecycle rules."),
    );
    expect(partOf(document, "cors")).toEqual(statement("cors", "CORS", "This bucket has no CORS rules."));
    expect(partOf(document, "tags")).toEqual(statement("tags", "Tags", "This bucket has no tags."));
    expect(partOf(document, "uploads")).toEqual(
      statement(
        "uploads",
        "Unfinished uploads",
        "The server lists no unfinished uploads in this bucket. MinIO and Silo list only those started since the server last started: in the console, list-multipart-uploads with a whole key as --prefix finds an older one.",
      ),
    );
    expect(json(partOf(document, "protection"))).toEqual({
      encryption: "not configured",
      object_lock: "not configured",
      public_access_block: "not configured",
    });
    expect(fake.lines()).toEqual(Object.keys(PLAIN).map((query) => `GET ${query === LIST ? "/" : "/sales"}?${query}`));
  });

  test("each setting the bucket has, in its part", async () => {
    const { surface } = fakeS3Surface(
      answering({
        "location=": xmlAnswer("<LocationConstraint/>"),
        "versioning=": xmlAnswer("<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>"),
        // A repeated name and a number past 2^53: what a parse would lose.
        "policy=": { body: '{"Id":1,"Id":12345678901234567890,"Statement":[]}' },
        "lifecycle=": xmlAnswer("<LifecycleConfiguration><Rule><ID>a</ID></Rule></LifecycleConfiguration>"),
        "cors=": xmlAnswer("<CORSConfiguration><CORSRule><ID>b</ID></CORSRule></CORSConfiguration>"),
        "encryption=": xmlAnswer(
          "<ServerSideEncryptionConfiguration><Rule><BucketKeyEnabled>true</BucketKeyEnabled></Rule></ServerSideEncryptionConfiguration>",
        ),
        "object-lock=": xmlAnswer(
          "<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>",
        ),
        "publicAccessBlock=": xmlAnswer(
          "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls></PublicAccessBlockConfiguration>",
        ),
        "tagging=": xmlAnswer("<Tagging><TagSet><Tag><Key>team</Key><Value>web</Value></Tag></TagSet></Tagging>"),
      }),
    );
    const document = await open(surface);
    expect(json(partOf(document, "overview"))).toMatchObject({
      location: "us-east-1",
      location_note: null,
      versioning: "Enabled",
    });
    expect(partOf(document, "policy")).toEqual({
      id: "policy",
      label: "Policy",
      text: '{\n  "Id": 1,\n  "Id": 12345678901234567890,\n  "Statement": []\n}',
      language: "json",
      form: "complete",
      origin: "rendered",
    });
    expect(json(partOf(document, "lifecycle"))).toEqual({ Rules: [{ ID: "a" }] });
    expect(json(partOf(document, "cors"))).toEqual({ CORSRules: [{ ID: "b" }] });
    expect(json(partOf(document, "protection"))).toEqual({
      encryption: { Rules: [{ BucketKeyEnabled: true }] },
      object_lock: { ObjectLockEnabled: "Enabled" },
      public_access_block: { BlockPublicAcls: true },
    });
    expect(json(partOf(document, "tags"))).toEqual([{ Key: "team", Value: "web" }]);
  });

  test("a tag key the server holds twice shows both values, as RustFS and Ceph keep them", async () => {
    const { surface } = fakeS3Surface(
      answering({
        "tagging=": xmlAnswer(
          "<Tagging><TagSet><Tag><Key>team</Key><Value>web</Value></Tag><Tag><Key>team</Key><Value>ops</Value></Tag></TagSet></Tagging>",
        ),
      }),
    );
    expect(json(partOf(await open(surface), "tags"))).toEqual([
      { Key: "team", Value: "web" },
      { Key: "team", Value: "ops" },
    ]);
  });

  test("a policy that is not JSON is shown as the text it is, and a deep one is not laid out past the bound", async () => {
    const broken = fakeS3Surface(answering({ "policy=": { body: '{"Version": oops' } }));
    expect(partOf(await open(broken.surface), "policy")).toEqual({
      id: "policy",
      label: "Policy",
      text: '{"Version": oops',
      language: "plaintext",
      form: "complete",
      origin: "stored",
    });
    const text = `${"[".repeat(3_000)}${"]".repeat(3_000)}`;
    const deep = fakeS3Surface(answering({ "policy=": { body: text } }));
    expect(partOf(await open(deep.surface), "policy")).toMatchObject({ text, language: "json", origin: "stored" });
  });

  test("pinned: no ListBuckets, and no word on the creation date", async () => {
    const { surface, fake } = fakeS3Surface(answering(), { database: "sales" });
    const overview = json(partOf(await open(surface), "overview")) as Record<string, unknown>;
    expect(overview.pinned).toBe(true);
    expect(Object.keys(overview).filter((name) => name.startsWith("created"))).toEqual([]);
    expect(fake.lines().filter((line) => line.startsWith("GET /?"))).toEqual([]);
    expect(fake.lines()).toHaveLength(10);
  });

  test("a bucket list that does not name the bucket, or names it without a date, says so", async () => {
    const absent = fakeS3Surface(answering({ [LIST]: xmlAnswer(bucketsXml(["archive"])) }));
    expect(json(partOf(await open(absent.surface), "overview"))).toMatchObject({
      created_unavailable: "The server's bucket list does not name this bucket.",
    });
    const cut = fakeS3Surface(answering({ [LIST]: xmlAnswer(bucketsXml(["archive"], { continuationToken: "t" })) }));
    expect(json(partOf(await open(cut.surface), "overview"))).toMatchObject({
      created_unavailable:
        "This bucket is not among the first 10,000 buckets this key may list, the most Studio reads.",
    });
    const undated = bucketsXml(["archive"]).replace("</Buckets>", "<Bucket><Name>sales</Name></Bucket></Buckets>");
    const dateless = fakeS3Surface(answering({ [LIST]: xmlAnswer(undated) }));
    expect(json(partOf(await open(dateless.surface), "overview"))).toMatchObject({
      created_unavailable: "The server's bucket list gives no creation date for this bucket.",
    });
  });

  test("a refused read says so in its own part or field, and every other part still shows", async () => {
    const plain = await open(fakeS3Surface(answering()).surface);
    const denied = (what: string, action: string) =>
      `This access key may not read the ${what} of bucket "sales" (s3:${action}). The server answers the same way for a bucket that does not exist, so this does not say that bucket "sales" exists.`;
    const rows: readonly (readonly [string, string, string | undefined, string])[] = [
      [
        LIST,
        "overview",
        "created_unavailable",
        "This access key may not list buckets (s3:ListAllMyBuckets). The server answers the same way for a bucket that does not exist. A key limited to some buckets works with one of them under Bucket.",
      ],
      ["location=", "overview", "location_unavailable", denied("location", "GetBucketLocation")],
      ["versioning=", "overview", "versioning_unavailable", denied("versioning", "GetBucketVersioning")],
      ["policy=", "policy", undefined, denied("policy", "GetBucketPolicy")],
      ["lifecycle=", "lifecycle", undefined, denied("lifecycle rules", "GetLifecycleConfiguration")],
      ["cors=", "cors", undefined, denied("CORS rules", "GetBucketCORS")],
      [
        "encryption=",
        "protection",
        "encryption_unavailable",
        denied("default encryption", "GetEncryptionConfiguration"),
      ],
      [
        "object-lock=",
        "protection",
        "object_lock_unavailable",
        denied("object lock", "GetBucketObjectLockConfiguration"),
      ],
      [
        "publicAccessBlock=",
        "protection",
        "public_access_block_unavailable",
        denied("public access block", "GetBucketPublicAccessBlock"),
      ],
      ["tagging=", "tags", undefined, denied("tags", "GetBucketTagging")],
      [
        "max-uploads=1000&prefix=&uploads=",
        "uploads",
        undefined,
        'This access key may not list unfinished uploads in bucket "sales" (s3:ListBucketMultipartUploads). The server answers the same way for a bucket that does not exist, so this does not say that bucket "sales" exists.',
      ],
    ];
    expect(rows.map(([query]) => query)).toEqual(Object.keys(PLAIN));
    await Promise.all(
      rows.map(async ([query, id, field, sentence]) => {
        const document = await open(fakeS3Surface(answering({ [query]: DENIED })).surface);
        const part = partOf(document, id);
        if (field === undefined) expect(part).toEqual({ id, label: part.label, unavailable: sentence });
        else expect(json(part)).toMatchObject({ [field]: sentence });
        const others = (parts: ObjectSourceDocument): ObjectSourcePart[] => parts.parts.filter((one) => one.id !== id);
        expect(others(document)).toEqual(others(plain));
      }),
    );
  });

  test("a server that answers 501 or 503 to one read loses that part alone", async () => {
    const { surface } = fakeS3Surface(
      answering({ "publicAccessBlock=": none("NotImplemented", 501), "policy=": none("SlowDown", 503) }),
    );
    const document = await open(surface);
    expect(json(partOf(document, "protection"))).toEqual({
      encryption: "not configured",
      object_lock: "not configured",
      public_access_block_unavailable:
        'This server does not implement GetPublicAccessBlock, so it cannot read the public access block of bucket "sales": it answered 501 Not Implemented.',
    });
    expect(partOf(document, "policy")).toEqual({
      id: "policy",
      label: "Policy",
      unavailable: "The server is overloaded (SlowDown); nothing was retried. Try again later.",
    });
  });

  test("at most four reads are in flight, and one that hangs keeps the page within the call's time", async () => {
    let flying = 0;
    let most = 0;
    const counted = Object.fromEntries(
      Object.entries(PLAIN).map(([query, answer]) => [
        query,
        async () => {
          flying += 1;
          most = Math.max(most, flying);
          if (query === "policy=") return NEVER();
          await Bun.sleep(1);
          flying -= 1;
          return answer;
        },
      ]),
    );
    const { surface } = fakeS3Surface(answering(counted), {}, undefined, 250);
    const started = performance.now();
    const document = await open(surface);
    expect(performance.now() - started).toBeLessThan(250);
    expect(most).toBe(4);
    expect(partOf(document, "policy")).toEqual({
      id: "policy",
      label: "Policy",
      unavailable:
        'The S3 server at http://localhost:9000 did not answer read the policy of bucket "sales" within 0.2 seconds; nothing was retried.',
    });
    expect(partOf(document, "tags")).toMatchObject({ statement: true });
  });

  test("a server that answers no read in time fails the document", async () => {
    const { surface } = fakeS3Surface(NEVER, {}, undefined, 50);
    const error = await open(surface).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TimeoutError);
    // The first read sent, never one that was not.
    expect((error as Error).message).toContain("did not answer list buckets within");
  });

  test("a server that cannot be reached fails the document with the first failure", async () => {
    let asked = 0;
    const { surface } = fakeS3Surface(() => {
      asked += 1;
      throw new TransportError("network", `Refused ${asked}`);
    });
    const error = await open(surface).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as Error).message).toBe("Could not reach the S3 server at http://localhost:9000: Refused 1");
  });

  test("one connection lost loses its part alone, whether it is the first read or a later one", async () => {
    const plain = await open(fakeS3Surface(answering()).surface);
    const lost = () => {
      throw new TransportError("network", "The server closed the connection without an answer");
    };
    const sentence =
      "Could not reach the S3 server at http://localhost:9000: The server closed the connection without an answer";
    const first = await open(fakeS3Surface(answering({ [LIST]: lost })).surface);
    expect(json(partOf(first, "overview"))).toMatchObject({ created_unavailable: sentence, location: "eu-west-1" });
    expect(first.parts.slice(1)).toEqual(plain.parts.slice(1));
    const later = await open(fakeS3Surface(answering({ "tagging=": lost })).surface);
    expect(partOf(later, "tags")).toEqual({ id: "tags", label: "Tags", unavailable: sentence });
  });

  test("a redirect, an answer past its bound and a full queue lose their part alone", async () => {
    const failing = (error: Error) => () => {
      throw error;
    };
    const { surface } = fakeS3Surface(
      answering({
        "policy=": failing(
          new TransportError("redirect", "redirected", {
            redirect: { status: 302, headers: [], headersTruncated: false },
          }),
        ),
        "lifecycle=": failing(new TransportError("too-large", "past the bound")),
        "cors=": failing(new QueryError("Too many requests are waiting.")),
        "tagging=": failing(
          new TransportError("redirect", "redirected", {
            redirect: { status: 301, headers: [["x-amz-bucket-region", "eu-west-1"]], headersTruncated: false },
          }),
        ),
      }),
    );
    const document = await open(surface);
    expect(partOf(document, "policy")).toMatchObject({
      unavailable: expect.stringContaining(
        'The endpoint answered read the policy of bucket "sales" with a redirect (HTTP 302)',
      ),
    });
    expect(partOf(document, "lifecycle")).toMatchObject({
      unavailable: expect.stringContaining("the most Studio reads for it, so it was dropped"),
    });
    expect(partOf(document, "cors")).toMatchObject({ unavailable: "Too many requests are waiting." });
    expect(partOf(document, "tags")).toMatchObject({
      unavailable:
        "This bucket is in region eu-west-1, and this connection signs for us-east-1: set Region to eu-west-1.",
    });
    expect(partOf(document, "overview")).toHaveProperty("text");
  });

  test("a defect in a read is no sentence: it fails the document", async () => {
    const { surface } = fakeS3Surface(
      answering({
        "policy=": () => {
          throw new TypeError("a defect");
        },
      }),
    );
    await expect(open(surface)).rejects.toThrow("a defect");
  });

  test("a read never sent, since four others hang, says so and names no wait on the server", async () => {
    const hanging = Object.fromEntries(
      ["versioning=", "policy=", "lifecycle=", "cors="].map((query) => [query, NEVER]),
    );
    const { surface, fake } = fakeS3Surface(answering(hanging), {}, undefined, 100);
    const document = await open(surface);
    expect(fake.lines()).toHaveLength(6);
    const unsent = "Studio did not ask for this: the reads before it used the time this page has.";
    expect(partOf(document, "tags")).toEqual({ id: "tags", label: "Tags", unavailable: unsent });
    expect(json(partOf(document, "protection"))).toEqual({
      encryption_unavailable: unsent,
      object_lock_unavailable: unsent,
      public_access_block_unavailable: unsent,
    });
    expect(partOf(document, "cors")).toMatchObject({
      unavailable: expect.stringContaining('did not answer read the CORS rules of bucket "sales" within 0.1 seconds'),
    });
  });

  test("an answer the server cut short loses its part alone: the server was reached", async () => {
    const { surface } = fakeS3Surface(
      answering({
        "policy=": () => {
          throw new TransportError("network", "The server ended the response before it was complete", {
            truncated: true,
          });
        },
      }),
    );
    const document = await open(surface);
    expect(partOf(document, "policy")).toEqual({
      id: "policy",
      label: "Policy",
      unavailable:
        "Could not reach the S3 server at http://localhost:9000: The server ended the response before it was complete",
    });
    expect(partOf(document, "tags")).toMatchObject({ statement: true });
  });

  test("a server that cuts short or redirects every read has answered: the page opens, a sentence in every part", async () => {
    const redirect = { status: 302, headers: [], headersTruncated: false };
    const cut = () => new TransportError("network", "The server ended the response early", { truncated: true });
    const sent = () => new TransportError("redirect", "redirected", { redirect });
    for (const [failure, sentence] of [
      [cut, "The server ended the response early"],
      [sent, "with a redirect (HTTP 302)"],
    ] as const) {
      const { surface } = fakeS3Surface(() => {
        throw failure();
      });
      // oxlint-disable-next-line no-await-in-loop -- one page after the other keeps a failure's page plain.
      const document = await open(surface);
      expect(partOf(document, "policy")).toMatchObject({ unavailable: expect.stringContaining(sentence) });
      expect(partOf(document, "tags")).toMatchObject({ unavailable: expect.stringContaining(sentence) });
    }
  });

  test("a defect ends the reads in flight, and sends none of the rest", async () => {
    const signals: AbortSignal[] = [];
    const { surface, fake } = fakeS3Surface((request) => {
      signals.push(request.signal);
      if (request.target.query === "policy=") throw new TypeError("a defect");
      return NEVER();
    });
    await expect(open(surface)).rejects.toThrow("a defect");
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, true, true, true]);
    await Bun.sleep(5);
    expect(fake.lines()).toHaveLength(4);
  });

  test("a cancel fails the document with the cancel's own reason", async () => {
    const { surface: base, context } = fakeS3Surface(NEVER);
    const stop = new AbortController();
    const surface: S3Surface = {
      ...base,
      fail: (error, operation) => toProviderError(error, operation, context, { signal: stop.signal }),
    };
    const reason = new QueryCancelledError("cancelled");
    const reading = open(surface, { signal: stop.signal, deadline: CALL.deadline }).catch((caught: unknown) => caught);
    await Bun.sleep(1);
    stop.abort(reason);
    expect(await reading).toBe(reason);
  });

  test("a closed connection is no refusal: it fails the whole document", async () => {
    const { surface: open, context } = fakeS3Surface(() => {
      throw new TransportError("aborted", "The transport is closed");
    });
    // disconnect() ends the session's lifetime before it closes the transport.
    const lifetime = new AbortController();
    lifetime.abort();
    const surface: S3Surface = {
      ...open,
      fail: (error, operation) => toProviderError(error, operation, context, { lifetime: lifetime.signal }),
    };
    const error = await readS3ObjectSource(surface, ["archive"], "bucket", undefined, CALL, NO_PREVIEW, Date.now).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as Error).message).toBe(S3_ERROR_SENTENCES.closed);
  });
});

describe("what the object calls send", () => {
  test("the object calls read metadata alone, with GET and HEAD: no object body is read outside the preview parts", async () => {
    const { surface, fake } = fakeS3Surface((request) => {
      if (request.method === "HEAD")
        return {
          status: 200,
          headers: [
            ["content-length", "52"],
            ["x-amz-tagging-count", "1"],
          ],
        };
      if (request.target.query === "max-buckets=10000") return xmlAnswer(bucketsXml(["sales"]));
      if (request.target.query === "location=") return xmlAnswer("<LocationConstraint>us-east-1</LocationConstraint>");
      if (request.target.query === "versioning=") return xmlAnswer("<VersioningConfiguration/>");
      if (request.target.query === "tagging=") return xmlAnswer("<Tagging><TagSet></TagSet></Tagging>");
      if (request.target.path === "/sales") return xmlAnswer(errorXml("NotImplemented", "no"), 501);
      throw new Error(`unexpected ${request.method} ${request.target.path}?${request.target.query}`);
    });
    await countS3Objects(surface, CALL);
    await listS3Objects(surface, "bucket", CALL);
    await readS3ObjectSource(surface, ["sales"], "bucket", undefined, CALL, NO_PREVIEW, Date.now);
    await readS3ObjectSource(surface, ["sales/a.csv"], "object", undefined, CALL, NO_PREVIEW, Date.now);
    expect(fake.lines()).toEqual([
      "GET /?max-buckets=10000",
      "GET /?max-buckets=10000",
      "GET /?max-buckets=10000",
      "GET /sales?location=",
      "GET /sales?versioning=",
      "GET /sales?policy=",
      "GET /sales?lifecycle=",
      "GET /sales?cors=",
      "GET /sales?encryption=",
      "GET /sales?object-lock=",
      "GET /sales?publicAccessBlock=",
      "GET /sales?tagging=",
      "GET /sales?max-uploads=1000&prefix=&uploads=",
      "HEAD /sales/a.csv",
      "GET /sales/a.csv?tagging=",
      "GET /sales?encoding-type=url&max-keys=101&prefix=a.csv&versions=",
    ]);
    expect(fake.exchanges.every(({ request }) => request.headers?.range === undefined)).toBe(true);
  });
});

describe("the object Source document", () => {
  // No x-amz-version-id, and a server that lists no versions: the versions of an object are versions.test.ts's.
  const HEAD_HEADERS: readonly (readonly [string, string])[] = [
    ["content-length", "52"],
    ["etag", '"834b9f7f9dd291dbc6083185d4ca07b0-2"'],
    ["last-modified", "Fri, 09 Oct 2026 14:04:23 GMT"],
    ["x-amz-meta-owner", "probe"],
    // "café" as the transport hands it: its UTF-8 bytes decoded as latin1.
    ["x-amz-meta-city", "caf\u00c3\u00a9"],
  ];
  const headWith =
    (extra: readonly (readonly [string, string])[]): FakeS3Handler =>
    (request) => {
      if (request.method === "HEAD")
        return { status: 200, headers: [...HEAD_HEADERS, ...extra], contentType: "text/csv" };
      if (request.target.query === "tagging=")
        return xmlAnswer("<Tagging><TagSet><Tag><Key>env</Key><Value>probe</Value></Tag></TagSet></Tagging>");
      if (request.target.query.endsWith("&versions=")) return xmlAnswer(errorXml("NotImplemented", "no"), 501);
      throw new Error(`unexpected ${request.method} ${request.target.path}?${request.target.query}`);
    };

  const versionsOf = (prefix: string) => `GET /sales?encoding-type=url&max-keys=101&prefix=${prefix}&versions=`;

  test("the Metadata part's fields, tags read when the HEAD counts some, after the preview parts", async () => {
    const { surface, fake } = fakeS3Surface(headWith([["x-amz-tagging-count", "1"]]));
    let asked: { head: ObjectHead; bucket: string; key: string } | undefined;
    const preview: ObjectSourcePart = { id: "preview", label: "Preview", unavailable: "stub preview" };
    const document = await readS3ObjectSource(
      surface,
      ["sales/2026/a.csv"],
      "object",
      undefined,
      CALL,
      async (input) => {
        asked = input;
        return [preview];
      },
      Date.now,
    );
    expect(fake.lines()).toEqual([
      "HEAD /sales/2026/a.csv",
      "GET /sales/2026/a.csv?tagging=",
      versionsOf("2026%2Fa.csv"),
    ]);
    expect(document.path).toEqual(["sales/2026/a.csv"]);
    expect(document.kind).toBe("object");
    expect(document.parts[1]).toMatchObject({
      id: "metadata",
      label: "Metadata",
      language: "json",
      origin: "rendered",
      form: "complete",
    });
    expect(json(document.parts[1])).toEqual({
      bucket: "sales",
      key: "2026/a.csv",
      size_bytes: 52,
      etag: "834b9f7f9dd291dbc6083185d4ca07b0-2",
      multipart_parts: 2,
      last_modified: "2026-10-09T14:04:23.000Z",
      content_type: "text/csv",
      content_encoding: null,
      storage_class: null,
      version_id: null,
      server_side_encryption: null,
      restore: null,
      archive_status: null,
      tags: [{ Key: "env", Value: "probe" }],
      user_metadata: { owner: ["probe"], city: ["café"] },
      missing_user_metadata: null,
      metadata_cut: false,
    });
    expect(document.parts[0]).toBe(preview);
    expect(asked).toMatchObject({ bucket: "sales", key: "2026/a.csv", head: { size: 52 } });
  });

  test("no tag count: no tagging request and tags null; a count of 0: [] with no request", async () => {
    const none = fakeS3Surface(headWith([]));
    const document = await readS3ObjectSource(
      none.surface,
      ["sales/a.csv"],
      "object",
      undefined,
      CALL,
      NO_PREVIEW,
      Date.now,
    );
    expect(none.fake.lines()).toEqual(["HEAD /sales/a.csv", versionsOf("a.csv")]);
    expect((json(document.parts[0]) as { tags: unknown }).tags).toBeNull();
    const zero = fakeS3Surface(headWith([["x-amz-tagging-count", "0"]]));
    const empty = await readS3ObjectSource(
      zero.surface,
      ["sales/a.csv"],
      "object",
      undefined,
      CALL,
      NO_PREVIEW,
      Date.now,
    );
    expect((json(empty.parts[0]) as { tags: unknown }).tags).toEqual([]);
    expect(zero.fake.lines()).toEqual(["HEAD /sales/a.csv", versionsOf("a.csv")]);
  });

  test("a tag key the server holds twice is shown with both its values", async () => {
    const { surface } = fakeS3Surface((request) =>
      request.target.query === "tagging="
        ? xmlAnswer(
            "<Tagging><TagSet><Tag><Key>team</Key><Value>web</Value></Tag><Tag><Key>team</Key><Value>ops</Value></Tag></TagSet></Tagging>",
          )
        : headWith([["x-amz-tagging-count", "2"]])(request),
    );
    const document = await readS3ObjectSource(
      surface,
      ["sales/a.csv"],
      "object",
      undefined,
      CALL,
      NO_PREVIEW,
      Date.now,
    );
    expect((json(document.parts[0]) as { tags: unknown }).tags).toEqual([
      { Key: "team", Value: "web" },
      { Key: "team", Value: "ops" },
    ]);
  });

  test("a refused tagging read puts its sentence beside tags: null", async () => {
    const { surface } = fakeS3Surface((request) =>
      request.method === "HEAD"
        ? { status: 200, headers: [...HEAD_HEADERS, ["x-amz-tagging-count", "2"]] }
        : xmlAnswer(errorXml("NotImplemented", "GetObjectTagging"), 501),
    );
    const document = await readS3ObjectSource(
      surface,
      ["sales/a.csv"],
      "object",
      undefined,
      CALL,
      NO_PREVIEW,
      Date.now,
    );
    expect(json(document.parts[0])).toMatchObject({
      tags: null,
      tags_unavailable:
        'This server does not implement GetObjectTagging, so it cannot read the tags of object "a.csv": it answered 501 Not Implemented.',
    });
  });

  test("a refused HEAD is the document's only part, and no preview is asked for", async () => {
    const { surface } = fakeS3Surface(() => ({ status: 404, headers: [["x-minio-error-code", "NoSuchKey"]] }));
    let asked = false;
    const document: ObjectSourceDocument = await readS3ObjectSource(
      surface,
      ["sales/gone.csv"],
      "object",
      undefined,
      CALL,
      async () => {
        asked = true;
        return [];
      },
      Date.now,
    );
    expect(document.parts).toEqual([
      { id: "metadata", label: "Metadata", unavailable: 'The server has no object "gone.csv" in bucket "sales".' },
    ]);
    expect(asked).toBe(false);
  });

  test("addressing refusals of the Source tab send no request", async () => {
    const pinned = fakeS3Surface(NO_REQUEST, { database: "sales" });
    expect(
      await refusal(
        readS3ObjectSource(pinned.surface, ["other/a.csv"], "object", undefined, CALL, NO_PREVIEW, Date.now),
      ),
    ).toBe('This connection reads only bucket "sales"; bucket "other" is outside it.');
    expect(
      await refusal(readS3ObjectSource(pinned.surface, ["other"], "bucket", undefined, CALL, NO_PREVIEW, Date.now)),
    ).toBe('This connection reads only bucket "sales"; bucket "other" is outside it.');
    expect(
      await refusal(readS3ObjectSource(pinned.surface, ["a b"], "bucket", undefined, CALL, NO_PREVIEW, Date.now)),
    ).toBe(
      'Studio does not open bucket "a b": a bucket it addresses is 1 to 255 letters, digits, dots, hyphens or underscores, starting and ending with a letter or digit.',
    );
    expect(
      await refusal(
        readS3ObjectSource(pinned.surface, ["sales//root.txt"], "object", undefined, CALL, NO_PREVIEW, Date.now),
      ),
    ).toBe(
      'Studio does not open "/root.txt": it begins with /, and a measured S3 server read a different key for such a name (Silo reads the key without its leading slash).',
    );
    expect(
      await refusal(readS3ObjectSource(pinned.surface, ["sales/"], "object", undefined, CALL, NO_PREVIEW, Date.now)),
    ).toBe("A bucket's own folder has no object to open.");
    expect(
      await refusal(
        readS3ObjectSource(pinned.surface, ["sales/../other/x"], "object", undefined, CALL, NO_PREVIEW, Date.now),
      ),
    ).toBe(
      'Studio does not open "../other/x": once its . and .. segments are resolved, it names no object inside bucket "sales", and a server or proxy that resolves them would read something else.',
    );
    expect(pinned.fake.exchanges).toHaveLength(0);
  });
});
