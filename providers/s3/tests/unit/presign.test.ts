/**
 * The link `aws s3 presign` makes: AWS's own example of a signed query, the address a client of the link sends, which
 * connections make none, in order and each in its sentence, and the command through the served record: what is refused
 * before anything is sent, the one HEAD before a link, the grid and its notices, and a link nowhere but in its cell.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { S3_AGENT_SENTENCES } from "../../src/agent-statement";
import { buildS3ConnectionOptions } from "../../src/connection-options";
import { QueryError, RefusedBeforeSendError } from "../../src/kinds";
import { linkKeys, presignedGet, S3_LINK_SENTENCES } from "../../src/presign";
import { testKeys, s3Connection } from "../helpers/connection";
import {
  bucketsXml,
  errorXml,
  type FakeS3Handler,
  fakeS3Transport,
  objectsXml,
  xmlAnswer,
} from "../helpers/fake-transport";
import {
  AGENT_STATEMENTS,
  fakeTransportSeam,
  type Opening,
  READ_ONLY_CONNECTION,
  rejection,
  served,
  servedProvider,
} from "../helpers/served";

const KEYS = testKeys();
const FAR_END: TunnelFarEnd = { host: "s3.internal", port: 9000 };
const FIXED = new Date("2026-10-09T13:14:43.700Z");
const SIGNATURE = /X-Amz-Signature=[0-9a-f]{64}/;

/** The query of `url` as names and decoded values, in the order they stand. */
const queryOf = (url: string): [string, string][] => [...new URL(url).searchParams.entries()];

describe("the signed query", () => {
  test("AWS's example of a presigned GET, signature and all", () => {
    // "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)" in the Amazon S3 API reference: the
    // example key pair, a day's life, and the virtual-hosted address the example names.
    const { url, origin, expiresAt } = presignedGet(
      {
        endpoint: "https://examplebucket.s3.amazonaws.com:443",
        path: "/test.txt",
        expiresInSeconds: 86_400,
        signedAt: new Date("2013-05-24T00:00:00Z"),
      },
      { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
      "us-east-1",
    );
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
    expect([origin, expiresAt]).toEqual(["https://examplebucket.s3.amazonaws.com", "2013-05-25T00:00:00.000Z"]);
  });

  test.each([
    ["http://localhost:9000", "http://localhost:9000/b/k?"],
    ["http://localhost:80", "http://localhost/b/k?"],
    ["https://s3.example.com:443", "https://s3.example.com/b/k?"],
    ["https://s3.example.com:80", "https://s3.example.com:80/b/k?"],
    ["https://S3.Example.COM:9000", "https://s3.example.com:9000/b/k?"],
    ["http://[::1]:9000", "http://[::1]:9000/b/k?"],
  ])("the address of %s is written as a client of the link sends it", (endpoint, start) => {
    // The signature covers the Host header, and a browser and curl send none of these another way.
    const { url, origin } = presignedGet(
      { endpoint, path: "/b/k", expiresInSeconds: 60, signedAt: FIXED },
      KEYS,
      "us-east-1",
    );
    expect(url).toStartWith(start);
    expect(new URL(url).href).toBe(url);
    expect(`${origin}/b/k?`).toBe(start);
  });
});

describe("the connections that make no link", () => {
  const keysOf = (connection: Record<string, unknown>, tunnelFarEnd?: TunnelFarEnd) =>
    linkKeys(
      buildS3ConnectionOptions({
        connection: s3Connection(connection),
        ...(tunnelFarEnd === undefined ? {} : { tunnelFarEnd }),
        refuseWrites: false,
        executionReadOnly: false,
      }),
    );

  test("one that does not allow it, one with no key and one through a tunnel, in that order; any other signs with its own pair", () => {
    const unsigned = { user: "", password: "" };
    expect(keysOf({})).toBe(S3_LINK_SENTENCES.notAllowed);
    expect(keysOf({ sharingLinks: "refuse" })).toBe(S3_LINK_SENTENCES.notAllowed);
    expect(keysOf(unsigned, FAR_END)).toBe(S3_LINK_SENTENCES.notAllowed);
    expect(keysOf({ ...unsigned, sharingLinks: "allow" }, FAR_END)).toBe(S3_LINK_SENTENCES.unsigned);
    expect(keysOf({ sharingLinks: "allow" }, FAR_END)).toBe(S3_LINK_SENTENCES.tunnelled("http://s3.internal:9000"));
    expect(keysOf({ sharingLinks: "allow" })).toEqual(KEYS);
  });

  test("the sentences", () => {
    expect(S3_LINK_SENTENCES.notAllowed).toBe(
      "This connection makes no sharing links: whoever holds one reads the object without a key until it expires, so Studio makes one only where Sharing links is Allowed on the connection. Nothing was sent.",
    );
    expect(S3_LINK_SENTENCES.unsigned).toBe(
      "This connection has no access key, so there is nothing to sign a link with. Nothing was sent.",
    );
    expect(S3_LINK_SENTENCES.tunnelled("http://s3.internal:9000")).toBe(
      "This connection goes through an SSH tunnel, and a link would name http://s3.internal:9000, which whoever opens it would have to reach without the tunnel, so Studio makes none. Nothing was sent.",
    );
  });
});

describe("the command", () => {
  // A link is dated by the clock its call's deadline is written on.
  beforeAll(() => setSystemTime(FIXED));
  afterAll(() => setSystemTime());

  const HEAD_OK: FakeS3Handler = (request) =>
    request.method === "HEAD"
      ? {
          status: 200,
          headers: [
            ["content-length", "5"],
            ["etag", '"e"'],
          ],
        }
      : xmlAnswer(bucketsXml(["sales"]));

  async function opened(opening: Opening, handler: FakeS3Handler = HEAD_OK) {
    const fake = fakeS3Transport(handler);
    const s3 = servedProvider(opening, served({ openTransport: fakeTransportSeam(fake.createTransport) }));
    await s3.connect();
    return { s3, sent: () => fake.lines().slice(1) };
  }
  const ALLOWED = { sharingLinks: "allow" };

  test("one HEAD of the object, then the link, until when it works and which address it names", async () => {
    const { s3, sent } = await opened({ connection: ALLOWED });
    const result = await s3.query("aws s3 presign 's3://sales/2026/a report (1).csv' --expires-in 60");
    expect(sent()).toEqual(["HEAD /sales/2026/a%20report%20%281%29.csv"]);
    expect(result.fields).toEqual(["Url", "ExpiresAt"]);
    expect(result.columnTypes).toEqual({ ExpiresAt: "timestamp" });
    const [{ Url: url, ExpiresAt: until }] = result.rows as [{ Url: string; ExpiresAt: string }];
    expect(result.rows).toHaveLength(1);
    // The seconds the signature's own date carries: 13:14:43 and a minute.
    expect(until).toBe("2026-10-09T13:15:43.000Z");
    expect(url).toStartWith("http://localhost:9000/sales/2026/a%20report%20%281%29.csv?");
    expect(queryOf(url).slice(0, -1)).toEqual([
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", `${KEYS.accessKeyId}/20261009/us-east-1/s3/aws4_request`],
      ["X-Amz-Date", "20261009T131443Z"],
      ["X-Amz-Expires", "60"],
      ["X-Amz-SignedHeaders", "host"],
    ]);
    expect(url).toMatch(SIGNATURE);
    expect(url).not.toContain(KEYS.secretAccessKey);
    expect(result.warnings?.map(({ message }) => message)).toEqual([
      "Until 2026-10-09T13:15:43.000Z, whoever holds this link reads the object without a key, and Studio cannot take it back.",
      "The link names http://localhost:9000, which is whatever machine it is opened on, so it works only on the one that runs Studio's server.",
    ]);
  });

  test.each(["127.0.0.1", "::1"])("%s is the machine a link is opened on, as localhost is", async (host) => {
    const { s3 } = await opened({ connection: { ...ALLOWED, host } });
    expect((await s3.query("aws s3 presign s3://sales/a.csv")).warnings?.[1]?.message).toEndWith(
      "which is whatever machine it is opened on, so it works only on the one that runs Studio's server.",
    );
  });

  test("15 minutes by default, and an address other machines may reach is named as that", async () => {
    const { s3 } = await opened({
      connection: { ...ALLOWED, host: "s3.example.com", allowInsecureAuth: true, region: "garage" },
    });
    const result = await s3.query("aws s3 presign s3://sales/a.csv");
    expect(result.rows[0].ExpiresAt).toBe("2026-10-09T13:29:43.000Z");
    expect(String(result.rows[0].Url)).toContain("%2F20261009%2Fgarage%2Fs3%2Faws4_request&");
    expect(result.warnings?.[1]?.message).toBe(
      "The link names http://s3.example.com:9000, so it works only where that address reaches this server.",
    );
  });

  test.each([
    ["GLACIER", [["x-amz-storage-class", "GLACIER"]], true],
    [
      "DEEP_ARCHIVE, while it is being restored",
      [
        ["x-amz-storage-class", "DEEP_ARCHIVE"],
        ["x-amz-restore", 'ongoing-request="true"'],
      ],
      true,
    ],
    [
      "an archive tier of Intelligent-Tiering",
      [
        ["x-amz-storage-class", "INTELLIGENT_TIERING"],
        ["x-amz-archive-status", "ARCHIVE_ACCESS"],
      ],
      true,
    ],
    [
      "GLACIER, restored",
      [
        ["x-amz-storage-class", "GLACIER"],
        ["x-amz-restore", 'ongoing-request="false", expiry-date="Fri, 23 Oct 2026 00:00:00 GMT"'],
      ],
      false,
    ],
    ["GLACIER_IR, which is read at once", [["x-amz-storage-class", "GLACIER_IR"]], false],
  ] as [string, [string, string][], boolean][])(
    "an object in %s: the grid says whether the link has to wait for a restore",
    async (_, headers, waits) => {
      const { s3 } = await opened({ connection: ALLOWED }, (request) =>
        request.method === "HEAD"
          ? { status: 200, headers: [["content-length", "5"], ["etag", '"e"'], ...headers] }
          : xmlAnswer(bucketsXml(["sales"])),
      );
      const { rowCount, warnings } = await s3.query("aws s3 presign s3://sales/a.csv");
      expect(rowCount).toBe(1);
      expect(warnings?.slice(2).map(({ message }) => message)).toEqual(
        waits
          ? ["The server keeps this object in an archive, so the link opens only once the object is restored."]
          : [],
      );
    },
  );

  test("on a connection set read-only too, since a link only reads", async () => {
    const { s3 } = await opened({ connection: ALLOWED, policy: READ_ONLY_CONNECTION });
    expect((await s3.query("aws s3 presign s3://sales/a.csv")).rowCount).toBe(1);
  });

  test("an object the server does not have makes no link", async () => {
    const { s3 } = await opened({ connection: ALLOWED }, (request) =>
      request.method === "HEAD"
        ? { status: 404 }
        : request.target.path === "/"
          ? xmlAnswer(bucketsXml(["sales"]))
          : xmlAnswer(errorXml("NoSuchKey", "no such key"), 404),
    );
    const error = await rejection(s3.query("aws s3 presign s3://sales/gone.csv"));
    expect(error).toBeInstanceOf(QueryError);
    expect((error as Error).message).toContain("gone.csv");
    expect((error as Error).message).not.toMatch(SIGNATURE);
  });

  test.each<[string, Opening, string]>([
    ["without the field", {}, S3_LINK_SENTENCES.notAllowed],
    ["with no key", { connection: { ...ALLOWED, user: "", password: "" } }, S3_LINK_SENTENCES.unsigned],
    [
      "through a tunnel",
      { connection: { ...ALLOWED, host: "127.0.0.1", port: 41_000 }, tunnelFarEnd: FAR_END },
      S3_LINK_SENTENCES.tunnelled("http://s3.internal:9000"),
    ],
  ])("refused %s, with nothing sent", async (_, opening, sentence) => {
    const { s3, sent } = await opened(opening);
    const error = await rejection(s3.query("aws s3 presign s3://sales/a.csv"));
    expect(error).toBeInstanceOf(RefusedBeforeSendError);
    expect((error as Error).message).toBe(sentence);
    expect(sent()).toEqual([]);
  });

  test("never to an object outside the bucket the connection is pinned to, with nothing sent", async () => {
    const { s3, sent } = await opened({ connection: { ...ALLOWED, database: "sales" } }, (request) =>
      request.method === "HEAD" ? HEAD_OK(request) : xmlAnswer(objectsXml({ keys: [] })),
    );
    const before = sent();
    const error = await rejection(s3.query("aws s3 presign s3://other/a.csv"));
    expect(error).toBeInstanceOf(RefusedBeforeSendError);
    expect((error as Error).message).toStartWith("The command names a bucket other than this connection's sales");
    expect(sent()).toEqual(before);
    expect((await s3.query("aws s3 presign s3://sales/a.csv")).rowCount).toBe(1);
  });

  test("never for the agent, on a connection that allows links, by either door, with nothing sent", async () => {
    const { s3, sent } = await opened({ connection: ALLOWED, policy: AGENT_STATEMENTS });
    const budget = { statementTimeoutMs: 5_000, maxResultRows: 10, maxResultBytes: 10_000 };
    const text = "aws s3 presign s3://sales/a.csv";
    // The host sends an agent's session no console execute, and the read-only one is read against the agent's own table.
    expect(String(await rejection(s3.query(text)))).not.toMatch(SIGNATURE);
    const refused = await rejection(s3.queryReadOnly(text, budget));
    expect(refused).toBeInstanceOf(RefusedBeforeSendError);
    expect((refused as Error).message).toBe(S3_AGENT_SENTENCES.metadataOnly);
    expect(sent()).toEqual([]);
  });

  test("the link stands in its cell alone: no notice and no other part of the answer holds a signature", async () => {
    // Studio's event and history keep the statement, the row count and an error's words, never a cell; what else the
    // package hands over has to hold none.
    const { s3 } = await opened({ connection: ALLOWED });
    const { results, ...rest } = await s3.execute("aws s3 presign s3://sales/a.csv");
    expect(JSON.stringify(rest)).not.toMatch(/X-Amz-|Signature/);
    expect(JSON.stringify(results.map(({ columns }) => columns))).not.toMatch(/X-Amz-|Signature/);
  });
});
