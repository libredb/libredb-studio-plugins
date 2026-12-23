/**
 * An object's stored bytes handed over as a file (`objects.content`, #154), through the served record: what `stat`
 * states and `read` asks for, an object changed between the two, a server that does not do what it was asked, the
 * objects and the sessions that are given nothing, and the file's name and type.
 *
 * The server is a store of versions that answers as the fixtures do, measured 2026-12-23 on RustFS 1.0.1, Silo
 * RELEASE.2026-09-16T00-00-00Z, Garage v2.4.1 and Ceph v20.2.5: an `If-Match` of another ETag is 412, a version id that
 * is gone is 404, and the version S3 calls "null" is named so by some and not named at all by others.
 */
import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CallRefusalError,
  checkContentAnswer,
  type ContentReadAnswer,
  type ContentReadRequest,
  type ContentRequest,
} from "@libredb/provider-sdk/calls";
import { S3_AGENT_WITHHELD } from "../../src/agent-surface";
import { S3_AGENT_CLIENT_MEMBERS } from "../../src/client";
import { contentFileName, contentMediaType, S3_CONTENT_SENTENCES } from "../../src/content";
import { AuthenticationError, ConnectionError, QueryError, TimeoutError } from "../../src/kinds";
import { TransportError } from "../../src/transport-failures";
import {
  bucketsXml,
  errorXml,
  type FakeS3Answer,
  type FakeS3Handler,
  fakeS3Transport,
  NO_VERSIONS_XML,
  objectsXml,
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

/** Every byte value twice over and three more: no text, and no whole number of ranges. */
const BINARY = Uint8Array.from({ length: 515 }, (_, index) => index % 256);
const utf8 = (text: string) => new TextEncoder().encode(text);

interface Stored {
  readonly bytes: Uint8Array;
  readonly etag: string;
  /** Absent: the one version a bucket that keeps none holds, which S3 calls "null". */
  readonly id?: string;
  readonly contentType?: string;
  readonly contentEncoding?: string;
  readonly headers?: readonly (readonly [string, string])[];
}

/** Which answers name the version S3 calls "null": RustFS's all do, Ceph's do where it is asked for so, Silo's none. */
type NamesNull = "always" | "asked" | "never";

/** The bucket `sales`. */
function store(namesNull: NamesNull = "never") {
  const objects = new Map<string, Stored[]>();
  let writes = 0;
  const answer: FakeS3Handler = ({ method, target, headers = {} }) => {
    const key = decodeURIComponent(target.path.slice("/sales/".length));
    const asked = new URLSearchParams(target.query).get("versionId");
    const kept = objects.get(key) ?? [];
    const found = asked === null ? kept.at(-1) : kept.find(({ id }) => (id ?? "null") === asked);
    const refusal = (status: number, code: string): FakeS3Answer =>
      method === "HEAD" ? { status } : xmlAnswer(errorXml(code, "refused"), status);
    if (found === undefined) return refusal(404, asked === null ? "NoSuchKey" : "NoSuchVersion");
    if (headers["if-match"] !== undefined && headers["if-match"] !== `"${found.etag}"`)
      return refusal(412, "PreconditionFailed");
    const namesIt = namesNull === "always" || (namesNull === "asked" && asked === "null");
    const name = found.id ?? (namesIt ? "null" : undefined);
    const common = {
      contentType: found.contentType ?? null,
      contentEncoding: found.contentEncoding ?? null,
    };
    const named = [
      ["etag", `"${found.etag}"`],
      ...(name === undefined ? [] : [["x-amz-version-id", name] as const]),
      ...(found.headers ?? []),
    ] as const;
    const size = found.bytes.length;
    if (method === "HEAD") return { ...common, headers: [...named, ["content-length", String(size)]] };
    const range = /^bytes=(\d+)-(\d+)$/.exec(headers.range ?? "");
    if (range === null) throw new Error(`a GET with the range ${headers.range}`);
    const [first, last] = [Number(range[1]), Math.min(Number(range[2]), size - 1)];
    if (first >= size) return refusal(416, "InvalidRange");
    return {
      ...common,
      status: 206,
      body: found.bytes.subarray(first, last + 1),
      headers: [...named, ["content-range", `bytes ${first}-${last}/${size}`]],
    };
  };
  return {
    answer,
    /** Writes the object, over the one version a bucket without versions keeps, or beside the others with an `id`. */
    put(key: string, bytes: Uint8Array | string, how: Omit<Partial<Stored>, "bytes"> = {}): void {
      writes += 1;
      const stored = { bytes: typeof bytes === "string" ? utf8(bytes) : bytes, etag: `etag-${writes}`, ...how };
      const kept = (objects.get(key) ?? []).filter(({ id }) => id !== stored.id);
      objects.set(key, [...kept, stored]);
    },
    /** Deletes the object, or the one version `id` names. */
    remove(key: string, id?: string): void {
      objects.set(key, id === undefined ? [] : (objects.get(key) ?? []).filter((stored) => stored.id !== id));
    },
  };
}

type Range = Pick<ContentReadRequest, "revision" | "size"> & Partial<Pick<ContentReadRequest, "offset" | "length">>;

/** `answer` served to a connection of `opening`, once its probe has passed. */
async function opened(answer: FakeS3Handler, opening: Opening = {}) {
  const fake = fakeS3Transport((request) => {
    if (request.target.path === "/") return xmlAnswer(bucketsXml(["sales"]));
    return request.target.path === "/sales" && request.target.query.includes("list-type=2")
      ? xmlAnswer(objectsXml({}))
      : answer(request);
  });
  const provider = servedProvider(opening, served({ openTransport: fakeTransportSeam(fake.createTransport) }));
  await provider.connect();
  const mark = fake.exchanges.length;
  return {
    provider,
    stat: (key: string, version?: string) => provider.statObjectContent([`sales/${key}`], "object", version),
    read: (key: string, { revision, size, offset = 0, length = size }: Range) =>
      provider.readObjectContent({ path: [`sales/${key}`], kind: "object", revision, size, offset, length }),
    /** Every request since the open: its method and target, and the two headers a read is held by. */
    sent: () =>
      fake.exchanges.slice(mark).map(({ request: { method, target, headers = {} } }) => ({
        line: `${method} ${target.path}${target.query === "" ? "" : `?${target.query}`}`,
        ...(headers.range === undefined ? {} : { range: headers.range }),
        ...(headers["if-match"] === undefined ? {} : { ifMatch: headers["if-match"] }),
      })),
  };
}

/** The stat's answer where it states an object, else a failure that names the sentence. */
function stated(answer: Awaited<ReturnType<Awaited<ReturnType<typeof opened>>["stat"]>>) {
  if ("unavailable" in answer) throw new Error(`the stat answered ${answer.unavailable}`);
  return answer;
}

describe("an object as a file", () => {
  test("a binary object is read in ranges, each a GET of exactly the range asked for, held to the ETag the HEAD answered", async () => {
    const sales = store();
    sales.put("img/logo.png", BINARY, { contentType: "image/png" });
    const { stat, read, sent } = await opened(sales.answer);
    const answer = await stat("img/logo.png");
    expect(answer).toEqual({ size: 515, revision: "etag:etag-1", fileName: "logo.png", mediaType: "image/png" });
    const request = { action: "stat", path: ["sales/img/logo.png"], kind: "object" } as const;
    expect(checkContentAnswer(request, answer).kind).toBe("read");
    const ranges = await Promise.all(
      [0, 200, 400].map((offset) => read("img/logo.png", { ...stated(answer), offset, length: 200 })),
    );
    const saved = Buffer.concat(ranges.map((range) => (range as { readonly bytes: Uint8Array }).bytes));
    expect(saved.equals(BINARY)).toBe(true);
    const line = "GET /sales/img/logo.png";
    expect(sent()).toEqual([
      { line: "HEAD /sales/img/logo.png" },
      { line, range: "bytes=0-199", ifMatch: '"etag-1"' },
      { line, range: "bytes=200-399", ifMatch: '"etag-1"' },
      // The length reaches past the object's end, and the range asked for does not.
      { line, range: "bytes=400-514", ifMatch: '"etag-1"' },
    ]);
  });

  test("a gzip-encoded object is saved as the gzip it is stored as", async () => {
    const gzip = Bun.gzipSync(utf8("id\n1\n"));
    const sales = store();
    sales.put("t.csv", gzip, { contentType: "text/csv", contentEncoding: "gzip" });
    const { stat, read } = await opened(sales.answer);
    const answer = stated(await stat("t.csv"));
    expect(answer).toMatchObject({ size: gzip.length, mediaType: "text/csv" });
    const { bytes } = (await read("t.csv", answer)) as { readonly bytes: Uint8Array };
    expect(Buffer.from(bytes).equals(gzip)).toBe(true);
  });

  test("an empty object is stated with one HEAD, and no range of it is ever asked for", async () => {
    const sales = store();
    sales.put("empty.txt", "");
    const { stat, read, sent } = await opened(sales.answer);
    const answer = stated(await stat("empty.txt"));
    expect(answer).toMatchObject({ size: 0, fileName: "empty.txt" });
    expect(await rejection(read("empty.txt", { ...answer, length: 1 }))).toBeInstanceOf(CallRefusalError);
    expect(sent()).toEqual([{ line: "HEAD /sales/empty.txt" }]);
  });

  test("a connection the user set read-only still saves an object", async () => {
    const sales = store();
    sales.put("a.txt", "on");
    const { stat, read } = await opened(sales.answer, { policy: READ_ONLY_CONNECTION });
    expect(await read("a.txt", stated(await stat("a.txt")))).toEqual({ bytes: Buffer.from("on") });
  });

  test("the multipart suffix of an ETag goes back whole", async () => {
    const sales = store();
    sales.put("big.bin", "bytes", { etag: "76e272a85b3037c386e8293a9b191c8c-2" });
    const { stat, read, sent } = await opened(sales.answer);
    await read("big.bin", stated(await stat("big.bin")));
    expect(sent().at(-1)).toMatchObject({ ifMatch: '"76e272a85b3037c386e8293a9b191c8c-2"' });
  });
});

describe("an object with versions", () => {
  test.each<readonly [string, (sales: ReturnType<typeof store>) => void, ContentReadAnswer]>([
    ["replaced", (sales) => sales.put("a.txt", "TWO", { id: "v2" }), { changed: true }],
    ["deleted", (sales) => sales.remove("a.txt"), { changed: true }],
    [
      "written again with the same bytes",
      (sales) => sales.put("a.txt", "one", { id: "v2", etag: "etag-1" }),
      { bytes: Buffer.from("ne") },
    ],
  ])(
    "the current object is read by its ETag, with no version id in any request; %s in the middle",
    async (_name, change, then) => {
      const sales = store();
      sales.put("a.txt", "one", { id: "v1" });
      const { stat, read, sent } = await opened(sales.answer);
      const answer = stated(await stat("a.txt"));
      expect(answer).toMatchObject({ size: 3, revision: "etag:etag-1" });
      expect(await read("a.txt", { ...answer, length: 1 })).toEqual({ bytes: Buffer.from("o") });
      change(sales);
      expect(await read("a.txt", { ...answer, offset: 1 })).toEqual(then);
      expect(sent()).toEqual([
        { line: "HEAD /sales/a.txt" },
        { line: "GET /sales/a.txt", range: "bytes=0-0", ifMatch: '"etag-1"' },
        { line: "GET /sales/a.txt", range: "bytes=1-2", ifMatch: '"etag-1"' },
      ]);
    },
  );

  test("the current object is read by its ETag also where the server names it null, as RustFS does", async () => {
    const sales = store("always");
    sales.put("a.txt", "old");
    const { stat, read, sent } = await opened(sales.answer);
    const answer = stated(await stat("a.txt"));
    expect(answer.revision).toBe("etag:etag-1");
    expect(await read("a.txt", answer)).toEqual({ bytes: Buffer.from("old") });
    expect(sent().at(-1)).toEqual({ line: "GET /sales/a.txt", range: "bytes=0-2", ifMatch: '"etag-1"' });
  });

  test("an older version is stated and read by its id", async () => {
    const sales = store();
    sales.put("a.txt", "first", { id: "v1" });
    sales.put("a.txt", "2nd", { id: "v2" });
    const { stat, read, sent } = await opened(sales.answer);
    const answer = stated(await stat("a.txt", "v1"));
    expect(answer).toMatchObject({ size: 5, revision: "version:v1" });
    expect(await read("a.txt", answer)).toEqual({ bytes: Buffer.from("first") });
    expect(sent()).toEqual([
      { line: "HEAD /sales/a.txt?versionId=v1" },
      { line: "GET /sales/a.txt?versionId=v1", range: "bytes=0-4" },
    ]);
  });

  test("a version asked for needs no ETag, since its id names the same bytes for as long as it is there", async () => {
    const { stat } = await opened(() => ({
      headers: [
        ["content-length", "3"],
        ["x-amz-version-id", "v1"],
      ],
    }));
    expect(await stat("a.txt", "v1")).toMatchObject({ size: 3, revision: "version:v1" });
  });

  test("a version deleted in the middle is changed", async () => {
    const sales = store();
    sales.put("a.txt", "one", { id: "v1" });
    sales.put("a.txt", "two", { id: "v2" });
    const { stat, read } = await opened(sales.answer);
    const answer = stated(await stat("a.txt", "v1"));
    sales.remove("a.txt", "v1");
    expect(await read("a.txt", answer)).toEqual({ changed: true });
  });

  test.each([
    ["named so by the server, as RustFS and Ceph do", "asked"],
    ["named in no answer, as on Silo", "never"],
  ] as const)(
    'the version S3 calls "null", asked for and %s, is read by that name and its ETag, since a write replaces it in place',
    async (_name, namesNull) => {
      const sales = store(namesNull);
      sales.put("a.txt", "old");
      const { stat, read, sent } = await opened(sales.answer);
      const answer = stated(await stat("a.txt", "null"));
      expect(answer.revision).toBe("null:etag-1");
      // A version written after it leaves it as it is, and one written over it does not.
      sales.put("a.txt", "newer", { id: "v2" });
      expect(await read("a.txt", answer)).toEqual({ bytes: Buffer.from("old") });
      expect(sent().at(-1)).toEqual({
        line: "GET /sales/a.txt?versionId=null",
        range: "bytes=0-2",
        ifMatch: '"etag-1"',
      });
      sales.put("a.txt", "NEW");
      expect(await read("a.txt", answer)).toEqual({ changed: true });
    },
  );

  test("a server that names no version, or another one, for the one asked for is refused in the console's words", async () => {
    const head = (id?: string): FakeS3Answer => ({
      headers: [
        ["content-length", "3"],
        ["etag", '"e1"'],
        ...(id === undefined ? [] : [["x-amz-version-id", id] as const]),
      ],
    });
    const ignoring = await opened(() => head());
    expect(await rejection(ignoring.stat("a.txt", "v1"))).toEqual(
      new QueryError(
        'The server named no version when asked for version "v1" of "a.txt" in bucket "sales", so it keeps none and what it sent is the object as it is now: save the object itself, not a version of it.',
      ),
    );
    const other = await opened(() => head("v9"));
    expect(await rejection(other.stat("a.txt", "v1"))).toEqual(
      new QueryError(
        'The server answered with version "v9" when asked for version "v1" of "a.txt" in bucket "sales", so Studio shows nothing of it.',
      ),
    );
    const console = await opened(() => head("v9"));
    expect(await rejection(console.provider.query("preview s3://sales/a.txt --version-id v1"))).toEqual(
      await rejection(other.stat("a.txt", "v1")),
    );
  });
});

describe("an object changed between two ranges", () => {
  test.each([
    ["overwritten", (sales: ReturnType<typeof store>) => sales.put("a.txt", "TWO")],
    ["overwritten by a shorter one", (sales: ReturnType<typeof store>) => sales.put("a.txt", "T")],
    ["deleted", (sales: ReturnType<typeof store>) => sales.remove("a.txt")],
  ])("%s, it is changed", async (_name, change) => {
    const sales = store();
    sales.put("a.txt", "one");
    const { stat, read } = await opened(sales.answer);
    const answer = stated(await stat("a.txt"));
    expect(await read("a.txt", { ...answer, length: 1 })).toEqual({ bytes: Buffer.from("o") });
    change(sales);
    expect(await read("a.txt", { ...answer, offset: 1 })).toEqual({ changed: true });
  });

  const ranged =
    (headers: readonly (readonly [string, string])[], status = 206): FakeS3Handler =>
    () => ({ status, body: "ne", headers });
  test.each<readonly [string, string, FakeS3Handler]>([
    ["a 412 with no body, as Garage's", "etag:e1", () => ({ status: 412 })],
    [
      "a 404 that Ceph answers for a version that is gone",
      "version:v1",
      () => xmlAnswer(errorXml("NoSuchKey", ""), 404),
    ],
    ["a 416 for a range inside the size", "etag:e1", () => ({ status: 416 })],
    [
      "a 416 that names the ETag stated",
      "etag:e1",
      ranged(
        [
          ["etag", '"e1"'],
          ["content-range", "bytes */1"],
        ],
        416,
      ),
    ],
    [
      "a 404 that names a delete marker and has no body, as AWS documents it",
      "etag:e1",
      () => ({ status: 404, headers: [["x-amz-delete-marker", "true"]] }),
    ],
    [
      "a 405 that names a delete marker, which took the place of the version null",
      "null:e1",
      () => ({ status: 405, headers: [["x-amz-delete-marker", "true"]] }),
    ],
    [
      "a whole object with another ETag, where the server ignored If-Match and the range",
      "etag:e1",
      ranged([["etag", '"e2"']], 200),
    ],
    [
      "another ETag, where the server ignored If-Match",
      "etag:e1",
      ranged([
        ["etag", '"e2"'],
        ["content-range", "bytes 1-2/3"],
      ]),
    ],
    [
      "another whole size",
      "etag:e1",
      ranged([
        ["etag", '"e1"'],
        ["content-range", "bytes 1-2/4"],
      ]),
    ],
  ])("%s is changed, and no byte of the answer is taken", async (_name, revision, answer) => {
    const { read } = await opened(answer);
    expect(await read("a.txt", { revision, size: 3, offset: 1 })).toEqual({ changed: true });
  });

  test("a 412 to a read that sent no If-Match says nothing of the version, so it is raised", async () => {
    const { read } = await opened(() => xmlAnswer(errorXml("PreconditionFailed", "no"), 412));
    expect(await rejection(read("a.txt", { revision: "version:v1", size: 3 }))).toBeInstanceOf(QueryError);
  });
});

/** The person is told what the server did: a save told as changed is started again, and would end the same way. */
describe("an answer that shows no change is raised, not told as an object replaced or deleted", () => {
  const NO_ETAG =
    "The server sent no usable ETag with the object's bytes, so Studio cannot tell whether the object changed while it was read.";
  const NO_VERSION =
    "The server named no version with the object's bytes, so Studio cannot tell whether they are of the version asked for.";
  const RANGE_REFUSED =
    "The server refused a range inside the size it stated for the version, so the version cannot be read.";
  const OTHER_SIZE = "The server's answer does not fit the size it stated for the object, so nothing of it was taken.";
  const page: FakeS3Handler = () => ({ status: 200, body: "<html>sign in</html>", contentType: "text/html" });
  const part =
    (...headers: readonly (readonly [string, string])[]): FakeS3Handler =>
    () => ({ status: 206, body: "ne", headers: [["content-range", "bytes 1-2/3"], ...headers] });

  test.each<readonly [string, string, string, FakeS3Handler]>([
    ["no ETag came with the range, so nothing says whose bytes they are", "etag:e1", NO_ETAG, part()],
    ["a proxy only weakened the ETag, which names no bytes", "etag:e1", NO_ETAG, part(["etag", 'W/"e1"'])],
    ["a proxy's sign-in page came in the object's place", "etag:e1", NO_ETAG, page],
    ["a proxy's sign-in page came in the version's place", "version:v1", NO_VERSION, page],
    ["no version id came with a version's range", "version:v1", NO_VERSION, part(["etag", '"e1"'])],
    [
      "another version came than the one asked for, and a version is never replaced",
      "version:v1",
      'The server answered with version "v2" when asked for version "v1" of "a.txt" in bucket "sales", so Studio shows nothing of it.',
      part(["x-amz-version-id", "v2"]),
    ],
    [
      "a version's range names another size, and a version is never replaced",
      "version:v1",
      OTHER_SIZE,
      () => ({
        status: 206,
        body: "ne",
        headers: [
          ["x-amz-version-id", "v1"],
          ["content-range", "bytes 1-2/4"],
        ],
      }),
    ],
    [
      "a 416 came for a range of a version, and a version is never replaced",
      "version:v1",
      RANGE_REFUSED,
      () => ({ status: 416 }),
    ],
  ])("%s: the person is told that, not that the object changed", async (_name, revision, sentence, answer) => {
    const { read } = await opened(answer);
    expect(await rejection(read("a.txt", { revision, size: 3, offset: 1 }))).toEqual(new QueryError(sentence));
  });

  test.each([
    ["shorter than its size, as a transfer cut on the way is", "on"],
    ["longer than its size", "one more"],
  ])(
    "the whole object came under its own ETag, %s: the person is told that, not that it changed",
    async (_name, body) => {
      const { read } = await opened(() => ({ status: 200, body, headers: [["etag", '"e1"']] }));
      expect(await rejection(read("a.txt", { revision: "etag:e1", size: 3 }))).toEqual(new QueryError(OTHER_SIZE));
    },
  );
});

describe("a server that does not send the range it was asked for", () => {
  const whole: FakeS3Handler = () => ({
    status: 200,
    body: "one",
    headers: [
      ["etag", '"e1"'],
      ["content-length", "3"],
    ],
  });
  const E1 = { revision: "etag:e1", size: 3 };

  test("a server that ignores ranges is refused, but for a range that is the whole object", async () => {
    const { read } = await opened(whole);
    const ignored = new QueryError(S3_CONTENT_SENTENCES.rangeIgnored);
    expect(await rejection(read("a.txt", { ...E1, offset: 1 }))).toEqual(ignored);
    expect(await rejection(read("a.txt", { ...E1, length: 2 }))).toEqual(ignored);
    expect(await read("a.txt", E1)).toEqual({ bytes: Buffer.from("one") });
    expect(S3_CONTENT_SENTENCES.rangeIgnored).toBe(
      "The server ignored the range Studio asked for and sent the object from its start, so the object cannot be read in parts.",
    );
  });

  test("a large object of a server that ignores ranges is cut at the range, not read to its end", async () => {
    const size = 32 * 1024 * 1024;
    let bound: number | undefined;
    const { read } = await opened((request) => {
      bound = request.truncateAt;
      return { status: 200, body: new Uint8Array(1024 * 1024), headers: [["etag", '"e1"']] };
    });
    const refused = await rejection(read("a.bin", { revision: "etag:e1", size, length: 512 * 1024 }));
    expect(refused).toEqual(new QueryError(S3_CONTENT_SENTENCES.rangeIgnored));
    expect(bound).toBe(512 * 1024);
  });

  test.each([
    ["no Content-Range", undefined, "ne", "noContentRange"],
    ["a Content-Range that names no size", "bytes 1-2/*", "ne", "noContentRange"],
    ["another start", "bytes 0-2/3", "ne", "otherRange"],
    ["another end", "bytes 1-1/3", "ne", "otherRange"],
    ["fewer bytes than its Content-Range names", "bytes 1-2/3", "n", "otherRange"],
    ["more bytes than its Content-Range names", "bytes 1-2/3", "nex", "otherRange"],
  ] as const)("a 206 with %s is refused", async (_name, contentRange, body, sentence) => {
    const { read } = await opened(() => ({
      status: 206,
      body,
      headers: [["etag", '"e1"'], ...(contentRange === undefined ? [] : [["content-range", contentRange] as const])],
    }));
    expect(await rejection(read("a.txt", { ...E1, offset: 1 }))).toEqual(
      new QueryError(S3_CONTENT_SENTENCES[sentence]),
    );
  });
});

describe("an object whose bytes are not handed over", () => {
  const headed = (...headers: readonly (readonly [string, string])[]): FakeS3Handler => {
    return ({ method }) =>
      method === "HEAD"
        ? { headers: [["content-length", "3"], ["etag", '"e1"'], ...headers] }
        : xmlAnswer(errorXml("InvalidObjectState", "archived"), 403);
  };

  test.each([
    ["no ETag", [["content-length", "3"]]],
    [
      "a version id and no ETag",
      [
        ["content-length", "3"],
        ["x-amz-version-id", "v1"],
      ],
    ],
    [
      "a weak ETag, which If-Match never matches",
      [
        ["content-length", "3"],
        ["etag", 'W/"e1"'],
      ],
    ],
    [
      "an ETag with a space, which no ETag holds",
      [
        ["content-length", "3"],
        ["etag", '"e 1"'],
      ],
    ],
    [
      "an ETag a header cannot carry back",
      [
        ["content-length", "3"],
        ["etag", '"\u00e9"'],
      ],
    ],
    ["no Content-Length", [["etag", '"e1"']]],
  ] as const)("one the server gives %s is refused in one sentence", async (_name, headers) => {
    const { stat, sent } = await opened(() => ({ headers }));
    expect(await stat("a.txt")).toEqual({
      unavailable:
        "The server sent no usable Content-Length, or no ETag that Studio can ask for these bytes by, so a change between two reads would go unseen and the object is not handed over.",
    });
    expect(sent()).toHaveLength(1);
  });

  test.each([
    ["GLACIER", [["x-amz-storage-class", "GLACIER"]]],
    ["DEEP_ARCHIVE", [["x-amz-storage-class", "DEEP_ARCHIVE"]]],
    [
      "an archive tier of INTELLIGENT_TIERING",
      [
        ["x-amz-storage-class", "INTELLIGENT_TIERING"],
        ["x-amz-archive-status", "ARCHIVE_ACCESS"],
      ],
    ],
    [
      "GLACIER, its restore still running",
      [
        ["x-amz-storage-class", "GLACIER"],
        ["x-amz-restore", 'ongoing-request="true"'],
      ],
    ],
  ] as const)("one in %s is refused in the sentence its preview gives, with one HEAD", async (_name, headers) => {
    const { provider, stat, sent } = await opened(headed(...headers));
    const answer = await stat("a.txt");
    expect(answer).toEqual({ unavailable: '"a.txt" is archived and must be restored before it can be read.' });
    expect(sent()).toEqual([{ line: "HEAD /sales/a.txt" }]);
    const { parts } = await provider.readObjectSource(["sales/a.txt"], "object");
    expect(parts.find(({ id }) => id === "preview")).toMatchObject(answer);
  });

  test.each([
    [
      "GLACIER, restored",
      [
        ["x-amz-storage-class", "GLACIER"],
        ["x-amz-restore", 'ongoing-request="false", expiry-date="Fri, 01 Jan 2027 00:00:00 GMT"'],
      ],
    ],
    ["GLACIER_IR, which is read at once", [["x-amz-storage-class", "GLACIER_IR"]]],
    ["STANDARD_IA", [["x-amz-storage-class", "STANDARD_IA"]]],
  ] as const)("one in %s is stated", async (_name, headers) => {
    const { stat } = await opened(headed(...headers));
    expect(await stat("a.txt")).toMatchObject({ size: 3, revision: "etag:e1" });
  });

  test("one archived after its stat is raised in the same sentence", async () => {
    const { stat, read } = await opened(headed());
    expect(await rejection(read("a.txt", stated(await stat("a.txt"))))).toEqual(
      new QueryError('"a.txt" is archived and must be restored before it can be read.'),
    );
  });

  const refusing = (status: number, code: string, headers: FakeS3Answer["headers"] = []): FakeS3Handler => {
    return ({ target }) =>
      target.query.includes("versions=")
        ? xmlAnswer(NO_VERSIONS_XML)
        : { ...xmlAnswer(errorXml(code, "refused"), status), headers };
  };

  test.each([
    ["one this key may not read", refusing(403, "AccessDenied"), "This access key may not read object"],
    [
      "one whose latest version is a delete marker",
      refusing(404, "NoSuchKey", [["x-amz-delete-marker", "true"]]),
      "is a delete marker",
    ],
    ["one that is not there", refusing(404, "NoSuchKey"), "The server has no object"],
  ])("%s is unavailable in the Source tab's sentence", async (_name, answer, words) => {
    const { provider, stat } = await opened(answer);
    const said = await stat("a.txt");
    expect((said as { readonly unavailable: string }).unavailable).toContain(words);
    const { parts } = await provider.readObjectSource(["sales/a.txt"], "object");
    expect(parts.find(({ id }) => id === "metadata")).toMatchObject(said);
  });

  test("a version that is a delete marker is unavailable, and a denied version names the grant it needs", async () => {
    const marker = await opened(() => ({ status: 405, headers: [["x-amz-delete-marker", "true"]] }));
    expect(await marker.stat("a.txt", "v1")).toEqual({
      unavailable: 'Version "v1" of "a.txt" in bucket "sales" is a delete marker, so it holds nothing to read.',
    });
    const denied = await opened(refusing(403, "AccessDenied"));
    expect((await denied.stat("a.txt", "v1")) as object).toMatchObject({
      unavailable: expect.stringContaining("(s3:GetObjectVersion)"),
    });
  });
});

describe("a failure that is not the object's", () => {
  const S1 = { revision: "version:v1", size: 3 };

  test.each([
    ["the current object", "etag:e1", "s3:GetObject"],
    ["a version", "version:v1", "s3:GetObjectVersion"],
  ])(
    "a right to read %s refused in the middle of a read is raised, and names its grant",
    async (_name, revision, action) => {
      const { read } = await opened(() => xmlAnswer(errorXml("AccessDenied", "no"), 403));
      const refused = await rejection(read("a.txt", { revision, size: 3 }));
      expect(refused).toBeInstanceOf(QueryError);
      expect((refused as Error).message).toContain(`may not read object "a.txt" in bucket "sales" (${action})`);
    },
  );

  test.each<readonly [string, FakeS3Handler, new (message: string) => Error]>([
    [
      "a lost connection",
      () => {
        throw new TransportError("network", "The request failed (ECONNRESET)");
      },
      ConnectionError,
    ],
    [
      "a timeout",
      () => {
        throw new TransportError("timeout", "late");
      },
      TimeoutError,
    ],
    ["a wrong secret", () => xmlAnswer(errorXml("SignatureDoesNotMatch", "no"), 403), AuthenticationError],
    ["an overloaded server", () => xmlAnswer(errorXml("SlowDown", "later"), 503), ConnectionError],
    ["a bucket that is gone", () => xmlAnswer(errorXml("NoSuchBucket", "gone"), 404), QueryError],
  ])("%s is raised by a read, never answered as unavailable or changed", async (_name, answer, kind) => {
    const { read } = await opened(answer);
    expect(await rejection(read("a.txt", S1))).toBeInstanceOf(kind);
  });

  test.each([400, 500, 501])("a HEAD answered with %i says nothing of the object, so it is raised", async (status) => {
    const { stat } = await opened(() => ({ status }));
    expect(await rejection(stat("a.txt"))).toBeInstanceOf(QueryError);
  });

  test("a failure of either action leaves the record as the SDK's error of its kind", async () => {
    const { provider } = await opened(() => ({ status: 500 }));
    const call = (request: ContentRequest) =>
      provider.record.objects?.content?.(provider.opened().handle, request, callContext());
    const at = { path: ["sales/a.txt"], kind: "object" } as const;
    const range = { revision: "etag:e1", size: 3, offset: 0, length: 3 };
    const refusals = [
      await rejection(call({ action: "stat", ...at })),
      await rejection(call({ action: "read", ...at, ...range })),
    ];
    expect(refusals.map((refused) => refusalOf(refused).kind)).toEqual(["query", "query"]);
  });

  test("a lost connection, a timeout and a wrong secret are raised by a stat", async () => {
    const failing: readonly (readonly [FakeS3Answer | TransportError, new (message: string) => Error])[] = [
      [new TransportError("network", "The request failed (ECONNRESET)"), ConnectionError],
      [new TransportError("timeout", "late"), TimeoutError],
      [xmlAnswer(errorXml("SignatureDoesNotMatch", "no"), 403), AuthenticationError],
    ];
    const refusals = await Promise.all(
      failing.map(async ([answer]) => {
        const { stat } = await opened(() => {
          if (answer instanceof TransportError) throw answer;
          return answer;
        });
        return rejection(stat("a.txt"));
      }),
    );
    refusals.forEach((refused, index) => expect(refused).toBeInstanceOf(failing[index]?.[1] as never));
  });

  test("a range has all of its call's time, and a stat the surfaces' ten seconds", async () => {
    const { stat, read } = await opened(() => {
      throw new TransportError("timeout", "late");
    });
    expect((await rejection(stat("a.txt"))) as Error).toMatchObject({
      message: expect.stringContaining("within 10 seconds"),
    });
    expect((await rejection(read("a.txt", S1))) as Error).toMatchObject({
      message: expect.stringContaining("within 60 seconds"),
    });
  });
});

describe("what is refused before anything is sent", () => {
  test("a revision no stat answers", async () => {
    const { read, sent } = await opened(store().answer);
    const revisions = [
      "e1",
      "etag:",
      'etag:"e1"',
      'etag:W/"e1"',
      "etag:a\r\nx: y",
      `etag:${"e".repeat(1_023)}`,
      "null",
      "null:",
      "version:",
      "version:null",
      "Version:v1",
      " etag:e1",
      "etag:e1\n",
    ];
    const refusals = await Promise.all(revisions.map((revision) => rejection(read("a.txt", { revision, size: 3 }))));
    for (const refused of refusals)
      expect(refused).toEqual(
        new QueryError("The revision is not one an object's stat answered, so nothing was read."),
      );
    expect(sent()).toEqual([]);
  });

  test("an address the Source tab does not open, in its words, by both actions", async () => {
    const { provider, sent } = await opened(store().answer, { connection: { database: "sales" } });
    // sales-2 begins with the pinned bucket's name and is another bucket.
    const paths = ["sales/", "sales//a", "sales/../x", "other/a.txt", "sales-2/a.txt", "-/a.txt"];
    for (const path of paths) {
      // oxlint-disable-next-line no-await-in-loop -- one address at a time, so a failure names it.
      const source = await rejection(provider.readObjectSource([path], "object"));
      expect(source).toBeInstanceOf(QueryError);
      const range = { revision: "etag:e1", size: 1, offset: 0, length: 1 };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await rejection(provider.statObjectContent([path], "object"))).toEqual(source);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await rejection(provider.readObjectContent({ path: [path], kind: "object", ...range }))).toEqual(source);
    }
    expect(sent()).toEqual([]);
  });

  test("a bucket, which has no content", async () => {
    const { provider, sent } = await opened(store().answer);
    const refused = await rejection(provider.statObjectContent(["sales"], "bucket"));
    expect(refused).toBeInstanceOf(CallRefusalError);
    expect((refused as CallRefusalError).message).toContain("/kind");
    expect(sent()).toEqual([]);
  });

  test.each([
    ["the agent read-only profile", AGENT_STATEMENTS],
    ["the operations profile, which MCP opens", AGENT_METADATA],
  ])("both actions on a session of %s", async (_name, policy) => {
    const sales = store();
    sales.put("a.txt", "one");
    const { stat, read, sent } = await opened(sales.answer, { policy });
    const withheld = new QueryError(S3_AGENT_WITHHELD.content);
    expect(await rejection(stat("a.txt"))).toEqual(withheld);
    expect(await rejection(stat("a.txt", "v1"))).toEqual(withheld);
    expect(await rejection(read("a.txt", { revision: "etag:etag-1", size: 3 }))).toEqual(withheld);
    expect(sent()).toEqual([]);
    // The same object is an editor's to save, so the refusal is the session's alone.
    expect(await (await opened(sales.answer, { policy: EDITOR })).stat("a.txt")).toMatchObject({ size: 3 });
  });

  test("the agent's client has no read of an object's bytes", () => {
    expect([...S3_AGENT_CLIENT_MEMBERS]).toEqual([
      "listBuckets",
      "headBucket",
      "getBucketLocation",
      "getBucketVersioning",
      "listBucketPage",
      "headObject",
    ]);
  });
});

describe("the file's name", () => {
  test.each([
    ["img/2026/logo.png", "logo.png"],
    ["plain", "plain"],
    ["folder/", "folder"],
    ["folder//", "folder"],
    ["a//b.txt", "b.txt"],
  ])("of %j is %j: the last segment that is not empty", (key, name) => {
    expect(contentFileName(key)).toBe(name);
  });

  test("past 1,024 characters is cut before its extension, and never inside a surrogate pair", () => {
    expect(contentFileName(`a/${"x".repeat(1_020)}.json`)).toBe(`${"x".repeat(1_019)}.json`);
    expect(contentFileName(`${"x".repeat(1_018)}\u{1F600}.json`)).toBe(`${"x".repeat(1_018)}.json`);
    expect(contentFileName("x".repeat(1_025))).toBe("x".repeat(1_024));
    // A leading dot begins a name, not an extension, and an extension as long as the bound does not fit.
    expect(contentFileName(`.${"x".repeat(1_024)}`)).toBe(`.${"x".repeat(1_023)}`);
    expect(contentFileName(`a.${"x".repeat(1_023)}`)).toBe(`a.${"x".repeat(1_022)}`);
  });
});

describe("the file's type", () => {
  test.each([
    ["the stored Content-Type", "a.csv", "text/plain; charset=utf-8", "text/plain; charset=utf-8"],
    ["the extension's, where the server says only binary/octet-stream", "a.csv", "binary/octet-stream", "text/csv"],
    [
      "the extension's, where it says only application/octet-stream",
      "A.PARQUET",
      "Application/Octet-Stream; x=1",
      "application/vnd.apache.parquet",
    ],
    ["the extension's, where a space stands before the ;", "a.csv", "binary/octet-stream ; x=1", "text/csv"],
    ["the extension's, where it says nothing", "a.tar.gz", null, "application/gzip"],
    ["none, where neither says", "a.bin", "binary/octet-stream", null],
    ["none, for a name with no extension", "csv", null, null],
    ["none, for a dot in a folder's name", "v1.csv/data", null, null],
    ["none a browser would run, by the name alone", "page.html", "binary/octet-stream", null],
  ])("is %s", (_name, key, contentType, mediaType) => {
    expect(contentMediaType(contentType, key)).toBe(mediaType);
  });

  test("is none for a stored type the transport may have cut at 1,024 characters, so a cut type is never told as the stored one", async () => {
    const typed = (length: number) => `text/plain; x=${"y".repeat(length - 14)}`;
    const server = createServer((request, response) => {
      const listing = objectsXml({});
      if (request.method === "GET") response.writeHead(200, { "content-type": "application/xml" }).end(listing);
      else {
        const length = Number(request.url?.split("/").at(-1));
        response.writeHead(200, { "content-type": typed(length), "content-length": "3", etag: '"e1"' }).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const provider = servedProvider({ connection: { host: "127.0.0.1", port, database: "sales" } }, served());
    try {
      await provider.connect();
      const types = await Promise.all(
        [1_023, 1_024, 1_025, 1_500].map(async (length) => {
          return stated(await provider.statObjectContent([`sales/${length}`], "object")).mediaType;
        }),
      );
      expect(types).toEqual([typed(1_023), null, null, null]);
    } finally {
      await provider.disconnect();
      server.close();
    }
  });
});
