/**
 * A file put into a bucket (`objects.upload`, #196), through the served record: who may, which names take one, what a
 * look says of the object that is there, a file whole and in parts, the condition each write carries, an outcome nobody
 * knows, and what is refused before anything is sent.
 *
 * The server is a store that keeps versions or not, checks the conditions or not, and answers as the fixtures do,
 * measured 2026-12-23 on RustFS 1.0.1, Silo RELEASE.2026-09-16T00-00-00Z, MinIO RELEASE.2025-10-15T17-29-55Z,
 * Garage v2.4.1 and Ceph v20.2.5: a condition that does not hold is 412, an If-Match of a key that is gone is 404
 * NoSuchKey, an upload that is gone is 404 NoSuchUpload, and Garage compares neither condition.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type OpenPolicy,
  UPLOAD_PART_BYTES,
  UPLOAD_PARTS_MAX,
  UPLOAD_TEXT_MAX,
  type UploadExpected,
  type UploadRequest,
} from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { S3_SHOWN_NAME_CHARS } from "../../src/constants";
import { QueryError, RefusedBeforeSendError } from "../../src/kinds";
import { createEngineTable, providerLimiter } from "../../src/limiter";
import { TransportError } from "../../src/transport-failures";
import { answerS3Upload, S3_UPLOAD_MAX_BYTES } from "../../src/upload";
import { createS3WriteClient } from "../../src/write-client";
import {
  bucketsXml,
  errorXml,
  type FakeS3Answer,
  type FakeS3Handler,
  fakeS3Surface,
  fakeS3Transport,
  objectsXml,
  TEST_TRANSPORT_OPTIONS,
  xmlAnswer,
} from "../helpers/fake-transport";
import {
  AGENT_METADATA,
  AGENT_STATEMENTS,
  callContext,
  EDITOR,
  fakeTransportSeam,
  type Opening,
  READ_ONLY_CONNECTION,
  refusalOf,
  rejection,
  served,
  servedProvider,
} from "../helpers/served";

const utf8 = (text: string) => new TextEncoder().encode(text);
const md5 = (...bytes: readonly Uint8Array[]) => {
  const hash = createHash("md5");
  for (const each of bytes) hash.update(each);
  return hash.digest("hex");
};
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("base64");
/** A part's receipt, as this package answers it: the SHA-256 the part was sent with, and the ETag the server gave. */
const receiptOf = (bytes: Uint8Array, etag = md5(bytes)) => `${sha256(bytes)}:${etag}`;
const RECEIPTS = [receiptOf(utf8("one")), receiptOf(utf8("two"))];
const ABSENT: UploadExpected = { state: "absent" };
const at = (revision: string): UploadExpected => ({ state: "revision", revision });
const XMLNS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';

interface Kept {
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly id: string | null;
  readonly type: string | undefined;
}

type Versioning = "off" | "enabled" | "suspended";

interface Lab {
  readonly versioning?: Versioning;
  /** Garage's way: neither condition is compared. */
  readonly ignoresConditions?: boolean;
}

/** The bucket `sales` of a server that takes files; `failing` answers a request in its place where it answers one. */
function store({ versioning = "off", ignoresConditions = false }: Lab = {}) {
  const objects = new Map<string, Kept>();
  const uploads = new Map<string, { key: string; type: string | undefined; parts: Map<number, Uint8Array> }>();
  let made = 0;
  const lab = {
    failing: undefined as FakeS3Handler | undefined,
    /** Runs right before a write is carried out: what another client does in the meantime. */
    meanwhile: undefined as (() => void) | undefined,
    versioning,
  };
  const refusal = (method: string, status: number, code: string): FakeS3Answer =>
    method === "HEAD" ? { status } : xmlAnswer(errorXml(code, "refused"), status);
  const versionHeaders = (id: string | null) => (id === null ? [] : [["x-amz-version-id", id] as const]);
  const put = (key: string, bytes: Uint8Array | string, type?: string, etag?: string): Kept => {
    made += 1;
    const raw = typeof bytes === "string" ? utf8(bytes) : bytes;
    const id = lab.versioning === "enabled" ? `v${made}` : lab.versioning === "suspended" ? "null" : null;
    const kept = { bytes: raw, etag: etag ?? md5(raw), id, type };
    objects.set(key, kept);
    return kept;
  };
  const blocked = (key: string, headers: Readonly<Record<string, string>>): FakeS3Answer | undefined => {
    if (ignoresConditions) return undefined;
    const there = objects.get(key);
    if (headers["if-none-match"] === "*" && there !== undefined) return refusal("PUT", 412, "PreconditionFailed");
    const match = headers["if-match"];
    if (match === undefined) return undefined;
    if (there === undefined) return refusal("PUT", 404, "NoSuchKey");
    return match === `"${there.etag}"` ? undefined : refusal("PUT", 412, "PreconditionFailed");
  };
  const answer: FakeS3Handler = async (request) => {
    const failed = await lab.failing?.(request);
    if (failed !== undefined) return failed;
    const { method, target, headers = {}, body } = request;
    const key = decodeURIComponent(target.path.slice("/sales/".length));
    const query = new URLSearchParams(target.query);
    const uploadId = query.get("uploadId");
    const there = objects.get(key);
    if (method === "HEAD" || method === "GET") {
      if (there === undefined) return refusal(method, 404, "NoSuchKey");
      return {
        headers: [
          ["etag", `"${there.etag}"`],
          ["content-length", String(there.bytes.length)],
          ...versionHeaders(there.id),
        ],
      };
    }
    if (query.has("uploads")) {
      const id = `upload&${uploads.size + 1}=`;
      uploads.set(id, { key, type: body?.contentType, parts: new Map() });
      return xmlAnswer(
        `<InitiateMultipartUploadResult ${XMLNS}><Bucket>sales</Bucket><Key>k</Key><UploadId>${id.replaceAll("&", "&amp;")}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    if (method === "DELETE") return { status: uploads.delete(uploadId ?? "") ? 204 : 404 };
    if (uploadId === null) {
      lab.meanwhile?.();
      const refused = blocked(key, headers);
      if (refused !== undefined) return refused;
      const kept = put(key, Uint8Array.from(body?.bytes ?? []), body?.contentType);
      return { headers: [["etag", `"${kept.etag}"`], ...versionHeaders(kept.id)] };
    }
    const upload = uploads.get(uploadId);
    if (upload === undefined || upload.key !== key) return refusal(method, 404, "NoSuchUpload");
    if (method === "PUT") {
      const bytes = Uint8Array.from(body?.bytes ?? []);
      upload.parts.set(Number(query.get("partNumber")), bytes);
      return { headers: [["etag", `"${md5(bytes)}"`]] };
    }
    lab.meanwhile?.();
    const refused = blocked(key, headers);
    if (refused !== undefined) return refused;
    const named = [
      ...new TextDecoder()
        .decode(body?.bytes)
        .matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]*)<\/ETag><ChecksumSHA256>([^<]*)</g),
    ];
    const parts = named.map(([, number, etag, checksum]) => {
      const bytes = upload.parts.get(Number(number));
      if (bytes === undefined || etag !== `"${md5(bytes)}"` || checksum !== sha256(bytes))
        throw new Error(`no part ${number} of ${etag} and ${checksum}`);
      return bytes;
    });
    uploads.delete(uploadId);
    const whole = new Uint8Array(Buffer.concat(parts));
    const kept = put(key, whole, upload.type, `${md5(whole)}-${parts.length}`);
    return {
      ...xmlAnswer(
        `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUploadResult ${XMLNS}><ETag>"${kept.etag}"</ETag></CompleteMultipartUploadResult>`,
      ),
      headers: versionHeaders(kept.id),
    };
  };
  return { answer, objects, uploads, lab, put };
}

/** `answer` served to a connection that allows writes, once its probe has passed. */
async function opened(answer: FakeS3Handler, opening: Opening = {}) {
  const fake = fakeS3Transport((request) => {
    if (request.target.path === "/") return xmlAnswer(bucketsXml(["sales"]));
    return request.target.path === "/sales" ? xmlAnswer(objectsXml({})) : answer(request);
  });
  const provider = servedProvider(
    { ...opening, connection: opening.connection ?? { writes: "allow" } },
    served({ openTransport: fakeTransportSeam(fake.createTransport) }),
  );
  await provider.connect();
  const mark = fake.exchanges.length;
  const target = (key: string) => ({ path: [`sales/${key}`], kind: "object" });
  return {
    provider,
    fake,
    ask: provider.uploadObject,
    look: (key: string) => provider.uploadObject({ action: "look", ...target(key) }),
    whole: (key: string, bytes: Uint8Array | string, expected = ABSENT, mediaType: string | null = null) =>
      provider.uploadObject({
        action: "whole",
        ...target(key),
        expected,
        mediaType,
        bytes: typeof bytes === "string" ? utf8(bytes) : bytes,
      }),
    begin: (key: string, size: number, expected = ABSENT, mediaType: string | null = null) =>
      provider.uploadObject({ action: "begin", ...target(key), expected, mediaType, size }),
    part: (key: string, upload: string, size: number, number: number, bytes: Uint8Array) =>
      provider.uploadObject({ action: "part", ...target(key), upload, size, number, bytes }),
    finish: (key: string, upload: string, size: number, receipts: readonly string[], expected = ABSENT) =>
      provider.uploadObject({ action: "finish", ...target(key), upload, expected, size, receipts }),
    abort: (key: string, upload: string) => provider.uploadObject({ action: "abort", ...target(key), upload }),
    /** Every request since the open. */
    requests: () => fake.exchanges.slice(mark).map(({ request }) => request),
    lines: () => fake.lines().slice(mark),
  };
}

type Session = Awaited<ReturnType<typeof opened>>;

/** One byte past a part, so an upload of two parts, with every byte value in it. */
const LARGE = Uint8Array.from({ length: UPLOAD_PART_BYTES + 1 }, (_, index) => (index * 31 + (index >> 8)) % 256);

/** Every part of `LARGE` sent under a fresh upload of `key`: what its finish takes. */
async function partsOf(session: Session, key: string, expected = ABSENT, mediaType: string | null = null) {
  const begun = await session.begin(key, LARGE.length, expected, mediaType);
  if (!("upload" in begun)) throw new Error("the upload was not begun");
  const receipts: string[] = [];
  for (const [index, bytes] of [LARGE.subarray(0, UPLOAD_PART_BYTES), LARGE.subarray(UPLOAD_PART_BYTES)].entries())
    receipts.push((await session.part(key, begun.upload, LARGE.length, index + 1, bytes)).receipt);
  return { upload: begun.upload, receipts };
}

/** One request of each action for `path`, as Studio's host could send it. */
const EVERY_ACTION = (path: string): readonly UploadRequest[] => {
  const target = { path: [path], kind: "object" } as const;
  return [
    { action: "look", ...target },
    { action: "whole", ...target, expected: ABSENT, mediaType: null, bytes: utf8("one") },
    { action: "begin", ...target, expected: ABSENT, mediaType: null, size: LARGE.length },
    { action: "part", ...target, upload: "u1", size: LARGE.length, number: 2, bytes: utf8("x") },
    { action: "finish", ...target, upload: "u1", expected: ABSENT, size: LARGE.length, receipts: RECEIPTS },
    { action: "abort", ...target, upload: "u1" },
  ];
};

/** Every action for `path` is refused with `sentence`: a look answers it, and every other one raises it as not sent. */
async function refusesEvery({ ask }: Session, path: string, sentence: string): Promise<void> {
  for (const request of EVERY_ACTION(path)) {
    if (request.action === "look") {
      expect(await ask(request)).toEqual({ refused: sentence });
      continue;
    }
    const error = await rejection(ask(request));
    expect(error).toEqual(new RefusedBeforeSendError(sentence));
  }
}

const never: FakeS3Handler = ({ method, target }) => {
  throw new Error(`nothing is asked, and ${method} ${target.path} was`);
};

describe("a connection that may not write", () => {
  const NOT_ALLOWED =
    "An upload writes, and this connection allows no writes: Studio writes to object storage only where Writes is Allowed on the connection. Nothing was sent.";
  const READ_ONLY =
    "An upload writes, and this connection is read-only: turn off Read-only in its settings to write. Nothing was sent.";
  const PROFILE =
    "An upload writes, and this run opens the connection read-only (agent execution profile). Nothing was sent.";

  test.each<[string, Record<string, unknown>, OpenPolicy, string | undefined, string]>([
    ["a connection saved before the field", {}, EDITOR, undefined, NOT_ALLOWED],
    ["a connection that does not allow it", { writes: "refuse" }, EDITOR, undefined, NOT_ALLOWED],
    ["a connection set read-only", { writes: "allow" }, READ_ONLY_CONNECTION, undefined, READ_ONLY],
    [
      "a read-only seed",
      { writes: "allow" },
      READ_ONLY_CONNECTION,
      "seed-1",
      "An upload writes, and this connection is read-only (set in the operator's seed file). Nothing was sent.",
    ],
    ["an agent's statement session", { writes: "allow" }, AGENT_STATEMENTS, undefined, PROFILE],
    ["an agent's metadata session", { writes: "allow" }, AGENT_METADATA, undefined, PROFILE],
  ])("%s is told so by every action, and nothing is sent", async (_name, connection, policy, seedId, sentence) => {
    const session = await opened(never, { connection, policy, ...(seedId === undefined ? {} : { seedId }) });
    // The refusal comes before the name is read, so a name that takes no file is refused for the connection too.
    for (const path of ["sales/a.txt", "sales/../b"]) await refusesEvery(session, path, sentence);
    expect(session.requests()).toEqual([]);
    expect(session.fake.built.map(({ writeMethods }) => writeMethods)).toEqual([undefined]);
  });

  test("a raised refusal reaches the host as one of nothing sent", async () => {
    const { provider } = await opened(never, { connection: { writes: "refuse" } });
    const request = { action: "abort", path: ["sales/a"], kind: "object", upload: "u1" } as const;
    const raised = await rejection(provider.record.objects?.upload?.(provider.opened().handle, request, callContext()));
    expect(refusalOf(raised)).toEqual({ kind: "refused-before-send", outcome: "not-sent", message: NOT_ALLOWED });
  });

  test("a session that holds no client that writes refuses, whatever its options say", async () => {
    const { surface, fake } = fakeS3Surface(never, { writes: "allow" });
    const context = { call: { signal: new AbortController().signal, deadline: Date.now() + 1_000 }, now: Date.now };
    const [look, whole] = EVERY_ACTION("sales/a.txt");
    const sentence = "This connection holds no client that writes, so nothing was sent.";
    expect(await answerS3Upload(surface, look as UploadRequest, "sales/a.txt", context)).toEqual({ refused: sentence });
    expect(await rejection(answerS3Upload(surface, whole as UploadRequest, "sales/a.txt", context))).toEqual(
      new RefusedBeforeSendError(sentence),
    );
    expect(fake.exchanges).toEqual([]);
  });
});

describe("a name that takes no file", () => {
  const DOTS =
    "Studio puts no file under %s: the key holds a . or .. segment, which a proxy may resolve to another object before the server reads it.";
  test.each([
    ["an empty key", "sales/", "A file needs a name inside its bucket, and this names the bucket alone."],
    ["no key at all", "sales", "A file needs a name inside its bucket, and this names the bucket alone."],
    [
      "a key that ends with /",
      "sales/a/",
      'Studio puts no file under "a/": a key that ends with / is shown as a folder, so the file could not be opened.',
    ],
    [
      "a key that begins with /",
      "sales//a",
      'Studio puts no file under "/a": the key begins with /, and a measured S3 server stores such a key without it (Garage and RustFS).',
    ],
    ["a . segment", "sales/a/./b", DOTS.replace("%s", '"a/./b"')],
    ["a .. segment inside the bucket", "sales/a/../b", DOTS.replace("%s", '"a/../b"')],
    ["a .. segment that leaves it", "sales/../b", DOTS.replace("%s", '"../b"')],
    ["a .. segment behind a backslash", "sales/a\\..\\..\\b", DOTS.replace("%s", '"a\\\\..\\\\..\\\\b"')],
    [
      "a key past 1,024 bytes",
      `sales/${"é".repeat(512)}x`,
      `Studio puts no file under ${JSON.stringify("é".repeat(S3_SHOWN_NAME_CHARS))}: the key is longer than 1,024 bytes, the longest S3 allows.`,
    ],
    [
      "half of a character",
      "sales/a\ud800",
      'Studio puts no file under "a\\ud800": the key holds half of a character, which no server stores.',
    ],
    [
      "a bucket Studio does not address",
      "-x/a",
      'Studio does not open bucket "-x": a bucket it addresses is 1 to 255 letters, digits, dots, hyphens or underscores, starting and ending with a letter or digit.',
    ],
  ])("%s is refused by every action, and nothing is sent", async (_name, path, sentence) => {
    const session = await opened(never);
    await refusesEvery(session, path, sentence);
    expect(session.requests()).toEqual([]);
  });

  test("a bucket outside the pin is refused by every action, and the pinned one takes the file", async () => {
    const server = store();
    const session = await opened(server.answer, { connection: { writes: "allow", database: "sales" } });
    await refusesEvery(
      session,
      "other/a.txt",
      'This connection reads only bucket "sales"; bucket "other" is outside it.',
    );
    expect(session.requests()).toEqual([]);
    expect(await session.whole("a.txt", "one")).toEqual({
      size: 3,
      notices: ["The file is written, and no object was there before it."],
    });
  });

  test("a key of exactly 1,024 bytes, and one with an empty segment inside it, are asked about", async () => {
    const { look } = await opened(store().answer);
    expect(await look("é".repeat(512))).toEqual({ there: null });
    expect(await look("a//b")).toEqual({ there: null });
  });
});

describe("a look", () => {
  test("a name nothing is under", async () => {
    const { look, lines } = await opened(store().answer);
    expect(await look("a b.txt")).toEqual({ there: null });
    expect(lines()[0]).toBe("HEAD /sales/a%20b.txt");
    expect(lines().every((line) => !/^(PUT|POST|DELETE)/.test(line))).toBe(true);
  });

  test("a deleted object is nothing", async () => {
    const { look } = await opened(() => ({ status: 404, headers: [["x-amz-delete-marker", "true"]] }));
    expect(await look("a.txt")).toEqual({ there: null });
  });

  test.each([
    [
      "off",
      "The object that is there is gone for good once the file takes its place, unless the bucket keeps versions, which the server does not say it does.",
    ],
    ["enabled", 'The object that is there is kept as version "v1", and the file becomes the object.'],
    [
      "suspended",
      "The object that is there is the version S3 calls null: it is kept where versioning is on for this bucket, and gone for good where it is suspended.",
    ],
  ] as const)(
    "an object in a bucket whose versioning is %s: its size, its ETag and what becomes of it",
    async (versioning, replaced) => {
      const server = store({ versioning });
      server.put("a.txt", "one");
      const { look } = await opened(server.answer);
      expect(await look("a.txt")).toEqual({ there: { size: 3, revision: md5(utf8("one")), replaced } });
    },
  );

  test.each([
    ["no ETag", [["content-length", "3"]]],
    [
      "a weak ETag, which If-Match never matches",
      [
        ["content-length", "3"],
        ["etag", 'W/"e1"'],
      ],
    ],
    ["no size", [["etag", '"e1"']]],
  ] as const)("an object with %s takes no file, since a change to it would go unseen", async (_name, headers) => {
    const { look } = await opened(() => ({ headers }));
    expect(await look("a.txt")).toEqual({
      refused:
        "The server sent no usable Content-Length or no usable ETag for the object that is there, so a change to it would go unseen and Studio puts no file in its place.",
    });
  });

  test("a right the server refuses, and a bucket that is not there, are raised", async () => {
    const denied = await opened(() => ({ status: 403 }));
    expect(((await rejection(denied.look("a.txt"))) as Error).message).toStartWith("This access key may not read");
    const gone = await opened(({ method }) =>
      method === "HEAD" ? { status: 404 } : xmlAnswer(errorXml("NoSuchBucket", "gone"), 404),
    );
    expect(await rejection(gone.look("a.txt"))).toMatchObject({
      kind: "query",
      message: 'The server has no bucket "sales". Nothing was written.',
    });
  });
});

describe("a whole file", () => {
  test.each([
    ["no bytes", new Uint8Array()],
    ["one byte", utf8("x")],
    ["every byte value", Uint8Array.from({ length: 256 }, (_, index) => index)],
  ])("%s, where nothing is there: one PutObject that carries the condition and the SHA-256", async (_name, bytes) => {
    const server = store();
    const session = await opened(server.answer);
    expect(await session.whole("a.bin", bytes, ABSENT, "text/plain; charset=utf-8")).toEqual({
      size: bytes.length,
      notices: ["The file is written, and no object was there before it."],
    });
    const put = session.requests().at(-1);
    expect(put?.method).toBe("PUT");
    expect(put?.target).toEqual({ path: "/sales/a.bin", query: "" });
    expect(put?.headers).toEqual({
      "if-none-match": "*",
      "x-amz-checksum-sha256": sha256(bytes),
    });
    expect(put?.body?.contentType).toBe("text/plain; charset=utf-8");
    expect(server.objects.get("a.bin")).toMatchObject({ bytes, type: "text/plain; charset=utf-8" });
  });

  test("a view into a larger buffer, whole and as a part: what is beside the file is not sent", async () => {
    // Asked without the served record, whose round trip hands on a copy that is no view.
    const { surface, fake } = fakeS3Surface(({ method }) =>
      method === "HEAD" ? { status: 404 } : { headers: [["etag", '"e"']] },
    );
    const transport = fake.createTransport({
      ...TEST_TRANSPORT_OPTIONS,
      requestHeaderNames: ["if-none-match", "x-amz-checksum-sha256"],
      writeMethods: ["PUT"],
    });
    const limiter = providerLimiter(createEngineTable({ perProvider: 4, perEngine: 4, queueDepth: 4 }));
    const writing = { ...surface, options: { ...surface.options, writes: true } };
    const asked = { ...writing, writer: createS3WriteClient(transport, limiter, "us-east-1") };
    const context = { call: { signal: new AbortController().signal, deadline: Date.now() + 5_000 }, now: Date.now };
    const bytes = utf8("BESIDEfileBESIDE").subarray(6, 10);
    const target = { path: ["sales/a.txt"], kind: "object" } as const;
    const whole = { action: "whole", ...target, expected: ABSENT, mediaType: null, bytes } as const;
    const part = { action: "part", ...target, upload: "u1", size: UPLOAD_PART_BYTES + 4, number: 2, bytes } as const;
    for (const request of [whole, part]) await answerS3Upload(asked, request, "sales/a.txt", context);
    const sent = fake.exchanges.filter(({ request }) => request.method === "PUT");
    expect(sent.map(({ request }) => new TextDecoder().decode(request.body?.bytes))).toEqual(["file", "file"]);
  });

  test("the payload is signed by its own hash, with the condition and the type", async () => {
    const { whole, fake } = await opened(store().answer);
    await whole("a.txt", "one", ABSENT, "text/plain");
    const signed = fake.exchanges.at(-1)?.signing?.headers;
    expect(signed?.["x-amz-content-sha256"]).toBe(createHash("sha256").update("one").digest("hex"));
    expect(signed?.authorization).toContain(
      "SignedHeaders=content-type;host;if-none-match;x-amz-checksum-sha256;x-amz-content-sha256;x-amz-date,",
    );
  });

  test("a file that states no type sends none", async () => {
    const { whole, requests } = await opened(store().answer);
    await whole("a.txt", "one");
    expect(requests().at(-1)?.body).toEqual({ bytes: utf8("one") });
  });

  test("over an object: it carries the revision the look answered, and says what became of the object", async () => {
    const server = store({ versioning: "enabled" });
    server.put("a b.txt", "one");
    const session = await opened(server.answer);
    const looked = await session.look("a b.txt");
    if (!("there" in looked) || looked.there === null) throw new Error("the object is there");
    expect(await session.whole("a b.txt", "two", at(looked.there.revision))).toEqual({
      size: 3,
      notices: [
        'The file is written, and the object it replaced is kept as version "v1".',
        "To bring it back, run aws s3api copy-object --bucket sales --key 'a b.txt' --copy-source 'sales/a b.txt?versionId=v1'.",
      ],
    });
    expect(session.requests().at(-1)?.headers?.["if-match"]).toBe(`"${looked.there.revision}"`);
    expect(session.requests().at(-1)?.headers?.["if-none-match"]).toBeUndefined();
  });

  test("over an object of a bucket without versions, and over a deleted one", async () => {
    const server = store();
    const { etag } = server.put("a.txt", "one");
    const { whole } = await opened(server.answer);
    expect(await whole("a.txt", "two", at(etag))).toEqual({
      size: 3,
      notices: [
        "The file is written, and it replaced the object that was there, which is gone unless the bucket keeps versions.",
      ],
    });
    const deleted = await opened(({ method }) =>
      method === "PUT"
        ? { headers: [["x-amz-version-id", "v3"]] }
        : { status: 404, headers: [["x-amz-delete-marker", "true"]] },
    );
    expect(await deleted.whole("a.txt", "two")).toEqual({
      size: 3,
      notices: ["The file is written over a delete marker, and the versions under it are kept."],
    });
  });

  test("a command to bring the object back that is too long to be a notice is left out", async () => {
    const key = "'".repeat(1_000);
    const server = store({ versioning: "enabled" });
    const { etag } = server.put(key, "one");
    const { whole } = await opened(server.answer);
    expect(await whole(key, "two", at(etag))).toEqual({
      size: 3,
      notices: ['The file is written, and the object it replaced is kept as version "v1".'],
    });
  });

  test.each([
    ["an object that is there now", ABSENT, "new"],
    ["an object that was replaced", at("0".repeat(32)), "new"],
    ["an object that is gone", at("0".repeat(32)), undefined],
  ])(
    "%s when the write looks again: changed, and nothing is written, on a server that checks no condition",
    async (_name, expected, now) => {
      const server = store({ ignoresConditions: true });
      if (now !== undefined) server.put("a.txt", now);
      const { whole, lines } = await opened(server.answer);
      expect(await whole("a.txt", "file", expected)).toEqual({ changed: true });
      expect(lines().some((line) => line.startsWith("PUT"))).toBe(false);
    },
  );

  test("an object made, replaced or deleted after the last look is not overwritten where the server checks the condition", async () => {
    const server = store();
    const { whole } = await opened(server.answer);
    server.lab.meanwhile = () => void server.put("a.txt", "theirs");
    expect(await whole("a.txt", "file")).toEqual({ changed: true });
    const { etag } = server.put("b.txt", "one");
    server.lab.meanwhile = () => void server.put("b.txt", "theirs");
    expect(await whole("b.txt", "file", at(etag))).toEqual({ changed: true });
    const gone = server.put("c.txt", "one");
    server.lab.meanwhile = () => void server.objects.delete("c.txt");
    expect(await whole("c.txt", "file", at(gone.etag))).toEqual({ changed: true });
    expect([...server.objects].map(([key, { bytes }]) => [key, new TextDecoder().decode(bytes)])).toEqual([
      ["a.txt", "theirs"],
      ["b.txt", "theirs"],
    ]);
  });

  test("a write that ran into another one is changed; a 412 without a body, as Garage sends one, is too", async () => {
    const answers = async (answer: FakeS3Answer) => {
      const server = store();
      const { whole } = await opened(server.answer);
      server.lab.failing = ({ method }) => (method === "PUT" ? answer : (undefined as never));
      return whole("a.txt", "one");
    };
    expect(await answers(xmlAnswer(errorXml("ConditionalRequestConflict", "again"), 409))).toEqual({ changed: true });
    expect(await answers({ status: 412 })).toEqual({ changed: true });
  });
});

const onWrite = (answer: () => FakeS3Answer): FakeS3Handler => {
  return ({ method }) => (method === "PUT" || method === "POST" ? answer() : (undefined as never));
};
const LOOK = "The file may be stored all the same: look at the object before you send the file again.";
const OPEN =
  "aws s3api list-multipart-uploads shows an upload that is still open, and aws s3api abort-multipart-upload ends it.";

describe("an outcome nobody knows", () => {
  test.each<[string, () => FakeS3Answer, string]>([
    [
      "a connection that was cut",
      () => {
        throw new TransportError("network", "socket hang up");
      },
      "Could not reach the S3 server at http://localhost:9000: socket hang up",
    ],
    ["a server that failed", () => xmlAnswer(errorXml("InternalError", "Try again."), 500), "(InternalError)"],
    [
      "a failure inside a success",
      () => xmlAnswer(errorXml("InternalError", "Try again.")),
      "InternalError: Try again.",
    ],
    ["a server that is overloaded", () => ({ status: 503 }), "HTTP 503"],
    // Refused with a status below 500, the same code says that nothing was stored.
    ["a server that failed at the bytes", () => xmlAnswer(errorXml("BadDigest", "mismatch"), 500), "(BadDigest)"],
    ["an answer that is no S3 answer", () => ({ body: "<html></html>" }), "something that is not an S3 answer"],
  ])("%s: a whole answers unconfirmed, never an error", async (_name, answer, words) => {
    const server = store();
    const { whole } = await opened(server.answer);
    server.lab.failing = onWrite(answer);
    const answered = await whole("a.txt", "one");
    if (!("unconfirmed" in answered)) throw new Error(JSON.stringify(answered));
    expect(answered.unconfirmed).toContain(words);
    expect(answered.unconfirmed).toEndWith(` ${LOOK}`);
  });

  test("a server that does not answer in time: unconfirmed, with the time it had", async () => {
    const server = store();
    const { whole } = await opened(server.answer, { queryTimeout: 1_000 });
    server.lab.failing = ({ method }) => (method === "PUT" ? new Promise(() => undefined) : (undefined as never));
    expect(await whole("a.txt", "one")).toEqual({
      unconfirmed: `The S3 server at http://localhost:9000 did not answer store "a.txt" in bucket "sales" within 1 second; nothing was retried. ${LOOK}`,
    });
  });

  test("a sentence of the server's without its full stop is given one before the next begins", async () => {
    const server = store();
    const { whole } = await opened(server.answer);
    server.lab.failing = onWrite(() => xmlAnswer(errorXml("InternalError", "Try again"), 500));
    expect(await whole("a.txt", "one")).toEqual({ unconfirmed: expect.stringContaining(`Try again. ${LOOK}`) });
    server.lab.failing = onWrite(() => {
      throw new TransportError("network", "The request failed (ECONNRESET)");
    });
    expect(await whole("a.txt", "one")).toEqual({ unconfirmed: expect.stringContaining(`(ECONNRESET). ${LOOK}`) });
  });

  test("a refusal is raised, since nothing was stored", async () => {
    const server = store();
    const { whole } = await opened(server.answer);
    server.lab.failing = onWrite(() => xmlAnswer(errorXml("AccessDenied", "Access Denied."), 403));
    expect(await rejection(whole("a.txt", "one"))).toEqual(
      new QueryError(
        'The server refused to store "a.txt" in bucket "sales": this access key may not do it (s3:PutObject). The server said: Access Denied.',
      ),
    );
    server.lab.failing = onWrite(() => xmlAnswer(errorXml("NoSuchKey", "odd"), 404));
    expect(await rejection(whole("a.txt", "one"))).toBeInstanceOf(QueryError);
    server.lab.failing = onWrite(() => ({ status: 412, body: "<html></html>" }));
    expect(await rejection(whole("a.txt", "one"))).toBeInstanceOf(QueryError);
  });

  test("a failure of the look is raised, and says that nothing was written", async () => {
    const { whole, lines } = await opened(() => ({ status: 503 }));
    const error = await rejection(whole("a.txt", "one"));
    expect(error).toMatchObject({ kind: "connection" });
    expect((error as Error).message).toEndWith("Nothing was written.");
    expect(lines().some((line) => line.startsWith("PUT"))).toBe(false);
  });
});

describe("a file in parts", () => {
  test("arrives whole: begun, each part under its number, and finished with the condition", async () => {
    const server = store();
    const session = await opened(server.answer);
    const { upload, receipts } = await partsOf(session, "big.bin", ABSENT, "application/zip");
    expect(upload).toBe("upload&1=");
    const sent = [LARGE.subarray(0, UPLOAD_PART_BYTES), LARGE.subarray(UPLOAD_PART_BYTES)];
    expect(receipts).toEqual(sent.map((bytes) => receiptOf(bytes)));
    expect(await session.finish("big.bin", upload, LARGE.length, receipts)).toEqual({
      size: LARGE.length,
      notices: ["The file is written, and no object was there before it."],
    });
    const kept = server.objects.get("big.bin");
    expect(kept?.type).toBe("application/zip");
    expect(Buffer.compare(kept?.bytes ?? utf8(""), LARGE)).toBe(0);
    const id = "upload%261%3D";
    expect(session.lines().filter((line) => !/^(HEAD|GET)/.test(line))).toEqual([
      "POST /sales/big.bin?uploads=",
      `PUT /sales/big.bin?partNumber=1&uploadId=${id}`,
      `PUT /sales/big.bin?partNumber=2&uploadId=${id}`,
      `POST /sales/big.bin?uploadId=${id}`,
    ]);
    const [begun, first, second, finished] = session
      .requests()
      .filter(({ method }) => method === "PUT" || method === "POST");
    // The type is the upload's, and so is the algorithm of the checksum that each part carries and the finish names.
    expect(begun?.body).toEqual({ bytes: new Uint8Array(), contentType: "application/zip" });
    expect(begun?.headers).toEqual({ "x-amz-checksum-algorithm": "SHA256" });
    expect([first, second].map((request) => request?.headers)).toEqual(
      sent.map((bytes) => ({ "x-amz-checksum-sha256": sha256(bytes) })),
    );
    expect(first?.body?.contentType).toBeUndefined();
    expect(finished?.headers).toEqual({ "if-none-match": "*" });
    expect(new TextDecoder().decode(finished?.body?.bytes)).toBe(
      `<CompleteMultipartUpload ${XMLNS}>${sent
        .map(
          (bytes, index) =>
            `<Part><PartNumber>${index + 1}</PartNumber><ETag>"${md5(bytes)}"</ETag><ChecksumSHA256>${sha256(bytes)}</ChecksumSHA256></Part>`,
        )
        .join("")}</CompleteMultipartUpload>`,
    );
    // The last request reads what is stored, to hold it to the file's size.
    expect(session.lines().at(-1)).toBe("HEAD /sales/big.bin");
  });

  test("a part is signed by its own hash, which every server measured holds its bytes to", async () => {
    const session = await opened(store().answer);
    await partsOf(session, "big.bin");
    expect(session.fake.exchanges.at(-1)?.signing?.headers["x-amz-content-sha256"]).toBe(
      createHash("sha256").update(LARGE.subarray(UPLOAD_PART_BYTES)).digest("hex"),
    );
  });

  test("a file that states no type begins with none", async () => {
    const session = await opened(store().answer);
    await session.begin("big.bin", LARGE.length);
    expect(session.requests().at(-1)?.body).toBeUndefined();
  });

  test("over an object: the finish carries the revision, and says what became of the object", async () => {
    const server = store({ versioning: "enabled" });
    const { etag } = server.put("big.bin", "one");
    const session = await opened(server.answer);
    const { upload, receipts } = await partsOf(session, "big.bin", at(etag));
    expect(await session.finish("big.bin", upload, LARGE.length, receipts, at(etag))).toMatchObject({
      size: LARGE.length,
      notices: [
        'The file is written, and the object it replaced is kept as version "v1".',
        expect.stringContaining("aws s3api copy-object"),
      ],
    });
    expect(session.requests().findLast(({ method }) => method === "POST")?.headers).toEqual({
      "if-match": `"${etag}"`,
    });
  });

  test("an object that is there when the upload begins: changed, and no upload is begun", async () => {
    const server = store();
    server.put("big.bin", "theirs");
    const { begin } = await opened(server.answer);
    expect(await begin("big.bin", LARGE.length)).toEqual({ changed: true });
    expect(server.uploads.size).toBe(0);
  });

  test("an object made while the parts went: changed, on a server that checks no condition too, and the parts stay for a finish that replaces it", async () => {
    for (const ignoresConditions of [true, false]) {
      const server = store({ ignoresConditions });
      const session = await opened(server.answer);
      const { upload, receipts } = await partsOf(session, "big.bin");
      const { etag } = server.put("big.bin", "theirs");
      expect(await session.finish("big.bin", upload, LARGE.length, receipts)).toEqual({ changed: true });
      expect(server.uploads.size).toBe(1);
      expect(await session.finish("big.bin", upload, LARGE.length, receipts, at(etag))).toMatchObject({
        size: LARGE.length,
      });
    }
  });

  test("an object made, replaced or deleted after the finish's last look is not overwritten where the server checks", async () => {
    const server = store();
    const session = await opened(server.answer);
    const first = await partsOf(session, "big.bin");
    server.lab.meanwhile = () => void server.put("big.bin", "theirs");
    expect(await session.finish("big.bin", first.upload, LARGE.length, first.receipts)).toEqual({ changed: true });
    const { etag } = server.put("big.bin", "one");
    server.lab.meanwhile = () => void server.objects.delete("big.bin");
    expect(await session.finish("big.bin", first.upload, LARGE.length, first.receipts, at(etag))).toEqual({
      changed: true,
    });
    expect(server.objects.size).toBe(0);
  });

  test("a finish that ran into another write is raised, since S3 asks for every part again", async () => {
    const server = store();
    const session = await opened(server.answer);
    const { upload, receipts } = await partsOf(session, "big.bin");
    server.lab.failing = ({ method }) =>
      method === "POST" ? xmlAnswer(errorXml("ConditionalRequestConflict", "again"), 409) : (undefined as never);
    expect(await rejection(session.finish("big.bin", upload, LARGE.length, receipts))).toEqual(
      new QueryError(
        'Another write to "big.bin" in bucket "sales" ran while the upload was finished, so the server stored nothing (ConditionalRequestConflict), and it asks for every part again: send the file again.',
      ),
    );
  });

  test("an upload that is gone is raised by a part and a finish, never answered as changed", async () => {
    const session = await opened(store().answer);
    const gone =
      'The server no longer holds this upload of "big.bin" in bucket "sales": it was completed or aborted, or another write to the object ended it. Look at the object before you send the file again.';
    expect(await rejection(session.part("big.bin", "u9", LARGE.length, 2, utf8("x")))).toEqual(new QueryError(gone));
    expect(await rejection(session.finish("big.bin", "u9", LARGE.length, RECEIPTS))).toEqual(new QueryError(gone));
  });

  test("an upload id the server refuses is not shown, since the person never typed it", async () => {
    const server = store();
    const session = await opened(server.answer);
    // RustFS's answer to an id that has not the form of its own.
    server.lab.failing = ({ method }) =>
      method === "HEAD" || method === "GET"
        ? (undefined as never)
        : xmlAnswer(errorXml("InvalidArgument", "Invalid upload id"), 400);
    const refused = 'The server refuses the upload of "big.bin" in bucket "sales": it is not one the server began.';
    expect(await rejection(session.part("big.bin", "u9", LARGE.length, 2, utf8("x")))).toEqual(new QueryError(refused));
    expect(await rejection(session.finish("big.bin", "u9", LARGE.length, RECEIPTS))).toEqual(new QueryError(refused));
    expect(((await rejection(session.abort("big.bin", "u9"))) as Error).message).toBe(`${refused} ${OPEN}`);
  });

  test("an upload of one key is not one of another: the path names the object, whatever the upload's text says", async () => {
    const server = store();
    const session = await opened(server.answer);
    const { upload, receipts } = await partsOf(session, "big.bin");
    expect(await rejection(session.finish("other.bin", upload, LARGE.length, receipts))).toBeInstanceOf(QueryError);
    expect(await rejection(session.abort("a.txt", "x&uploads=&prefix=/../../b"))).toBeDefined();
    expect(session.lines().at(-1)).toBe("DELETE /sales/a.txt?uploadId=x%26uploads%3D%26prefix%3D%2F..%2F..%2Fb");
    expect(server.objects.size).toBe(0);
  });
});

describe("the time and the stop of a call", () => {
  /** One action of `session` under a deadline and a signal of its own. */
  const under = ({ provider }: Session, request: UploadRequest, deadlineMs: number, signal?: AbortSignal) =>
    provider.record.objects?.upload?.(provider.opened().handle, request, callContext(deadlineMs, null, signal));
  const actions = EVERY_ACTION("sales/a.txt");

  test("a look has the surfaces' ten seconds, and every other action all of its call's time", async () => {
    const session = await opened(() => {
      throw new TransportError("timeout", "late");
    });
    for (const request of actions)
      expect(((await rejection(session.ask(request))) as Error).message).toContain(
        request.action === "look" ? "within 10 seconds" : "within 60 seconds",
      );
  });

  test("a write has all of its call's time once the look is answered", async () => {
    const server = store();
    const session = await opened(server.answer);
    server.lab.failing = onWrite(() => {
      throw new TransportError("timeout", "late");
    });
    expect(await session.whole("a.txt", "one")).toEqual({ unconfirmed: expect.stringContaining("within 60 seconds") });
  });

  test("a call with less than a second left sends nothing and says that its time is up", async () => {
    const session = await opened(never);
    const late = (op: string) =>
      `The S3 server at http://localhost:9000 did not answer ${op} "a.txt" in bucket "sales" within 0 seconds; nothing was retried.`;
    const said = {
      look: `${late("read object")} Nothing was written.`,
      whole: `${late("read object")} Nothing was written.`,
      begin: `${late("read object")} Nothing was written.`,
      part: `${late("store a part of")} Nothing was sent.`,
      finish: `${late("read object")} Nothing was written.`,
      abort: `${late("abort an upload of")} Nothing was sent. ${OPEN}`,
    };
    for (const request of actions) {
      const refused = refusalOf(await rejection(under(session, request, 999)));
      expect(refused).toEqual({ kind: "timeout", message: said[request.action] });
    }
    expect(session.requests()).toEqual([]);
  });

  test("a cancelled upload says so: before its write nothing was written, and after it the file may be stored", async () => {
    for (const [held, said] of [
      ["HEAD", "The upload was cancelled. Nothing was written."],
      ["PUT", `The upload was cancelled. ${LOOK}`],
    ] as const) {
      const server = store();
      const session = await opened(server.answer);
      const going = new AbortController();
      server.lab.failing = ({ method }) => {
        if (method !== held) return undefined as never;
        going.abort();
        return new Promise(() => undefined);
      };
      const request = actions.find(({ action }) => action === "whole") as UploadRequest;
      const ended = under(session, request, 60_000, going.signal);
      if (held === "PUT") expect(await ended).toEqual({ unconfirmed: said });
      else expect(refusalOf(await rejection(ended))).toEqual({ kind: "cancelled", message: said });
    }
  });
});

describe("what a finish answers where the outcome is open", () => {
  const LOOK = "Look at the object before you send the file again.";
  const COMPLETE = `<CompleteMultipartUploadResult ${XMLNS}/>`;

  async function finished(completion: FakeS3Answer, after?: FakeS3Handler) {
    const server = store();
    const session = await opened(server.answer);
    const { upload, receipts } = await partsOf(session, "big.bin");
    let sent = false;
    server.lab.failing = (request) => {
      if (request.method === "POST") {
        sent = true;
        return completion;
      }
      return sent ? (after?.(request) as never) : (undefined as never);
    };
    return session.finish("big.bin", upload, LARGE.length, receipts);
  }
  const stored: FakeS3Handler = () => ({
    headers: [
      ["content-length", String(LARGE.length)],
      ["etag", '"e"'],
    ],
  });

  test("a failure inside a success, a page and a cut answer are unconfirmed", async () => {
    for (const completion of [
      xmlAnswer(errorXml("InternalError", "Try again.")),
      xmlAnswer("<html></html>"),
      xmlAnswer("<CompleteMultipartUploadResult"),
      xmlAnswer(""),
    ])
      expect(await finished(completion, stored)).toEqual({
        unconfirmed: expect.stringMatching(/The file may be stored all the same: look at the object before/),
      });
  });

  test("a refusal inside a success is what it says", async () => {
    expect(await finished(xmlAnswer(errorXml("PreconditionFailed", "no")))).toEqual({ changed: true });
    expect(await rejection(finished(xmlAnswer(errorXml("InvalidPart", "no"))))).toBeInstanceOf(QueryError);
  });

  test("white space before the answer, which S3 sends while it puts the parts together, is read past", async () => {
    const answer = xmlAnswer(` \n  <?xml version="1.0" encoding="UTF-8"?>\n\n${COMPLETE}`);
    expect(await finished(answer, stored)).toMatchObject({ size: LARGE.length });
    expect(
      await finished(xmlAnswer(`  <?xml version="1.0"?>${errorXml("PreconditionFailed", "no").slice(38)}`)),
    ).toEqual({
      changed: true,
    });
  });

  test("another size, no size, no object, and an object that cannot be read are unconfirmed", async () => {
    const complete = xmlAnswer(COMPLETE);
    expect(
      await finished(complete, () => ({
        headers: [
          ["content-length", "7"],
          ["etag", '"e"'],
        ],
      })),
    ).toEqual({
      unconfirmed: `The server says that the file is stored, but the object it answers with has 7 bytes and the file 8,388,609. ${LOOK}`,
    });
    const larger = [
      ["content-length", String(LARGE.length + 1)],
      ["etag", '"e"'],
    ] as const;
    expect(await finished(complete, () => ({ headers: larger }))).toEqual({
      unconfirmed: `The server says that the file is stored, but the object it answers with has 8,388,610 bytes and the file 8,388,609. ${LOOK}`,
    });
    expect(await finished(complete, () => ({ headers: [["etag", '"e"']] }))).toEqual({
      unconfirmed: `The server says that the file is stored, but it sent no usable size for the object. ${LOOK}`,
    });
    expect(
      await finished(complete, ({ method }) =>
        method === "HEAD" ? { status: 404 } : xmlAnswer(errorXml("NoSuchKey", "no"), 404),
      ),
    ).toEqual({
      unconfirmed: `The server says that the file is stored, but Studio could not read the object back. The server has no object "big.bin" in bucket "sales". ${LOOK}`,
    });
    expect(
      await finished(complete, () => {
        throw new TransportError("network", "socket hang up");
      }),
    ).toEqual({ unconfirmed: expect.stringContaining(`socket hang up. ${LOOK}`) });
  });

  test("a failure of the look before it is raised", async () => {
    const server = store();
    const session = await opened(server.answer);
    const { upload, receipts } = await partsOf(session, "big.bin");
    server.lab.failing = () => ({ status: 503 });
    expect(await rejection(session.finish("big.bin", upload, LARGE.length, receipts))).toMatchObject({
      kind: "connection",
    });
  });
});

describe("an upload that is given up", () => {
  const LEFT = OPEN;

  test("is aborted, and one that is gone already is too", async () => {
    const server = store();
    const session = await opened(server.answer);
    const { upload } = await partsOf(session, "big.bin");
    expect(await session.abort("big.bin", upload)).toEqual({ aborted: true });
    expect(server.uploads.size).toBe(0);
    for (const code of ["NoSuchUpload", "NoSuchKey"]) {
      server.lab.failing = () => xmlAnswer(errorXml(code, "gone"), 404);
      expect(await session.abort("big.bin", upload)).toEqual({ aborted: true });
    }
  });

  test("a failure is raised and names the commands that find and end the upload", async () => {
    const server = store();
    const session = await opened(server.answer);
    for (const answer of [
      xmlAnswer(errorXml("AccessDenied", "no"), 403),
      xmlAnswer(errorXml("NoSuchBucket", "no"), 404),
      xmlAnswer(errorXml("InternalError", "no"), 500),
    ]) {
      server.lab.failing = () => answer;
      const error = await rejection(session.abort("big.bin", "u1"));
      expect(error).toMatchObject({ kind: "query" });
      expect((error as Error).message).toEndWith(` ${LEFT}`);
      expect((error as Error).message).not.toContain("run it again");
    }
    expect(((await rejection(session.abort("big.bin", "u1"))) as Error).message).toEndWith(
      `(InternalError). no. The upload may be aborted all the same. ${LEFT}`,
    );
  });

  test("a begin whose answer is lost or cannot be read is raised, and says that an upload may be open", async () => {
    const server = store();
    const session = await opened(server.answer);
    for (const answer of [
      xmlAnswer("<html></html>"),
      xmlAnswer(`<InitiateMultipartUploadResult ${XMLNS}/>`),
      xmlAnswer(errorXml("InternalError", "no"), 500),
    ]) {
      server.lab.failing = ({ method }) => (method === "POST" ? answer : (undefined as never));
      const error = await rejection(session.begin("big.bin", LARGE.length));
      expect(error).toMatchObject({ kind: "query" });
      expect((error as Error).message).toEndWith(` An upload may have been left open: ${LEFT}`);
    }
  });

  test.each([
    ["with a space", "a b"],
    ["longer than Studio sends", "x".repeat(1_025)],
  ])("an upload id %s is refused where the server gives it, since nothing could be sent with it", async (_name, id) => {
    const server = store();
    const session = await opened(server.answer);
    server.lab.failing = ({ method }) =>
      method === "POST"
        ? xmlAnswer(
            `<InitiateMultipartUploadResult ${XMLNS}><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
          )
        : (undefined as never);
    expect(((await rejection(session.begin("big.bin", LARGE.length))) as Error).message).toBe(
      `The server began the upload under an id that Studio cannot send back, so no part of the file was sent. ${LEFT}`,
    );
  });

  test("a part whose answer is lost is raised, and one with no ETag to finish by is too", async () => {
    const server = store();
    const session = await opened(server.answer);
    server.lab.failing = () => xmlAnswer(errorXml("InternalError", "no"), 500);
    const lost = await rejection(session.part("big.bin", "u1", LARGE.length, 2, utf8("x")));
    expect((lost as Error).message).toEndWith(" The part may be stored all the same; sending it again replaces it.");
    for (const headers of [[], [["etag", 'W/"e"']]] as const) {
      server.lab.failing = () => ({ headers });
      expect(await rejection(session.part("big.bin", "u1", LARGE.length, 2, utf8("x")))).toEqual(
        new QueryError("The server stored part 2 of the file without a usable ETag, which the upload is finished by."),
      );
    }
  });

  test("an ETag that a receipt has no room for beside the checksum is an error, and the longest that fits is whole", async () => {
    const server = store();
    const session = await opened(server.answer);
    const answers = (length: number) => {
      server.lab.failing = () => ({ headers: [["etag", `"${"e".repeat(length)}"`]] });
      return session.part("big.bin", "u1", LARGE.length, 2, utf8("x"));
    };
    const { receipt } = await answers(211);
    expect(receipt).toBe(receiptOf(utf8("x"), "e".repeat(211)));
    expect(receipt).toHaveLength(UPLOAD_TEXT_MAX.receipt);
    server.lab.failing = undefined;
    await rejection(session.finish("big.bin", "u1", LARGE.length, [receipt, receipt]));
    const body = session.requests().findLast(({ method }) => method === "POST")?.body;
    expect(new TextDecoder().decode(body?.bytes)).toContain(`<ETag>"${"e".repeat(211)}"</ETag>`);
    expect(await rejection(answers(212))).toEqual(
      new QueryError(
        "The server stored part 2 of the file under an ETag of 212 characters, and Studio carries at most 211 of one to the finish of the upload.",
      ),
    );
  });

  test.each([
    ["BadDigest", "RustFS, Ceph and AWS"],
    ["InvalidDigest", "Garage"],
    ["XAmzContentChecksumMismatch", "Silo and MinIO"],
    ["XAmzContentSHA256Mismatch", "Silo, MinIO and Ceph of the signed hash"],
  ])("bytes refused with %s (%s) did not arrive as they were sent, a part's and a whole file's", async (code) => {
    const server = store();
    const session = await opened(server.answer);
    server.lab.failing = ({ method }) =>
      method === "PUT" ? xmlAnswer(errorXml(code, "mismatch"), 400) : (undefined as never);
    const lost = (what: string) =>
      new QueryError(
        `The server refused to store ${what} in bucket "sales": the bytes did not arrive as they were sent (${code}). Send the file again.`,
      );
    expect(await rejection(session.part("big.bin", "u1", LARGE.length, 2, utf8("x")))).toEqual(
      lost('a part of "big.bin"'),
    );
    expect(await rejection(session.whole("a.txt", "one"))).toEqual(lost('"a.txt"'));
  });
});

describe("a request that names what Studio did not hand out", () => {
  const TYPE =
    "The type %s is not one a Content-Type header can carry, so the file was not sent: it is type/subtype, with parameters after a semicolon, in at most 255 plain characters.";
  test.each([
    ["a line break, which would begin another header", "text/plain\r\nx-amz-acl: public-read"],
    ["no subtype", "text"],
    ["a space in the type", "text /plain"],
    ["a character outside ASCII", "text/plain; name=é"],
    ["a control character in a parameter", "text/plain; a=\u0001"],
    ["a space at its end", "text/plain; "],
    ["more than 255 characters", `text/${"p".repeat(251)}`],
  ])("a type with %s is refused, and nothing is sent", async (_name, mediaType) => {
    const session = await opened(never);
    const shown = JSON.stringify(Array.from(mediaType).slice(0, S3_SHOWN_NAME_CHARS).join(""));
    const refused = new RefusedBeforeSendError(TYPE.replace("%s", shown));
    expect(await rejection(session.whole("a.txt", "one", ABSENT, mediaType))).toEqual(refused);
    expect(await rejection(session.begin("a.txt", LARGE.length, ABSENT, mediaType))).toEqual(refused);
    expect(session.requests()).toEqual([]);
  });

  test("a type of 255 characters is sent", async () => {
    const { whole, requests } = await opened(store().answer);
    const mediaType = `text/${"p".repeat(250)}`;
    await whole("a.txt", "one", ABSENT, mediaType);
    expect(requests().at(-1)?.body?.contentType).toBe(mediaType);
  });

  test("a revision, an upload or a receipt that is not one it answered is refused, and nothing is sent", async () => {
    const session = await opened(never);
    const refused = async (promise: Promise<unknown>, what: string) =>
      expect(await rejection(promise)).toEqual(
        new RefusedBeforeSendError(`The ${what} is not one this upload was answered, so nothing was sent.`),
      );
    for (const bad of ['a"b', "a b", "é", "x".repeat(1_023)]) {
      await refused(session.whole("a", "one", at(bad)), "revision");
      await refused(session.begin("a", LARGE.length, at(bad)), "revision");
      await refused(session.finish("a", "u1", LARGE.length, RECEIPTS, at(bad)), "revision");
    }
    for (const bad of ["a b", "\r\n", "é", "x".repeat(1_025)]) {
      await refused(session.part("a", bad, LARGE.length, 2, utf8("x")), "upload");
      await refused(session.finish("a", bad, LARGE.length, RECEIPTS), "upload");
      await refused(session.abort("a", bad), "upload");
    }
    const sum = sha256(utf8("one"));
    for (const bad of [
      "e1",
      sum,
      `${sum}:`,
      `:${sum}`,
      `${sum}e1`,
      `${sum} :e1`,
      ` ${sum}:e1`,
      `${sum}:e1\n`,
      `${sum}:"e1"`,
      `${sum}:a b`,
      `${sum}:</ETag>\n`,
      // Base64 of 31 bytes, of 33, in the URL alphabet, with a bit set past the 32 bytes, and with no padding.
      `${Buffer.alloc(31).toString("base64")}:e1`,
      `${Buffer.alloc(33).toString("base64")}:e1`,
      `-${sum.slice(1)}:e1`,
      `${"A".repeat(42)}B=:e1`,
      `${sum.slice(0, -1)}:e1`,
    ])
      await refused(session.finish("a", "u1", LARGE.length, [receiptOf(utf8("one")), bad]), "receipt");
    expect(session.requests()).toEqual([]);
  });

  test("a receipt is written into the finish as text, never as markup", async () => {
    const session = await opened(store().answer);
    await rejection(
      session.finish("a", "u1", LARGE.length, [receiptOf(utf8("one"), "<a>&"), receiptOf(utf8("two"), "e2")]),
    );
    const body = session.requests().findLast(({ method }) => method === "POST")?.body;
    expect(body?.contentType).toBe("application/xml");
    expect(new TextDecoder().decode(body?.bytes)).toBe(
      `<CompleteMultipartUpload ${XMLNS}><Part><PartNumber>1</PartNumber><ETag>"&#60;a&#62;&#38;"</ETag><ChecksumSHA256>${sha256(utf8("one"))}</ChecksumSHA256></Part><Part><PartNumber>2</PartNumber><ETag>"e2"</ETag><ChecksumSHA256>${sha256(utf8("two"))}</ChecksumSHA256></Part></CompleteMultipartUpload>`,
    );
  });
});

describe("the most a file may have", () => {
  const kind = manifest.engines[0]?.objects.objectKinds.find(({ id }) => id === "object") as unknown as {
    takesUpload?: { maxBytes: number };
  };

  test("is 48 GiB, and what the manifest states", () => {
    expect(S3_UPLOAD_MAX_BYTES).toBe(48 * 1024 ** 3);
    expect(S3_UPLOAD_MAX_BYTES).toBeLessThan(UPLOAD_PARTS_MAX * UPLOAD_PART_BYTES);
    expect(kind.takesUpload).toEqual({ maxBytes: S3_UPLOAD_MAX_BYTES });
  });

  test("is finished by a body of less than 1 MiB, the most of one that Ceph reads", async () => {
    const session = await opened(store().answer);
    const receipt = receiptOf(utf8("part"), md5(utf8("part")));
    const receipts = Array.from({ length: S3_UPLOAD_MAX_BYTES / UPLOAD_PART_BYTES }, () => receipt);
    // The store holds no such parts, so its answer is a refusal; what is read is the request.
    await rejection(session.finish("big.bin", "upload&1=", S3_UPLOAD_MAX_BYTES, receipts));
    const body = session.requests().findLast(({ method }) => method === "POST")?.body;
    expect(new TextDecoder().decode(body?.bytes).match(/<Part>/g)).toHaveLength(receipts.length);
    expect(body?.bytes.length).toBeLessThan(1024 * 1024);
  });

  test("begins an upload, and one byte more is refused by the host's own check", async () => {
    const session = await opened(store().answer);
    expect(await session.begin("big.bin", S3_UPLOAD_MAX_BYTES)).toEqual({ upload: "upload&1=" });
    expect(await rejection(session.begin("big.bin", S3_UPLOAD_MAX_BYTES + 1))).toBeInstanceOf(Error);
  });
});
