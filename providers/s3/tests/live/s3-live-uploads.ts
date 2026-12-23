/**
 * What a live row needs on a fixture server that no command of the console makes: the unfinished upload row A79 aborts,
 * the bucket with a default retention row A98 puts a file into, and the checksum a server keeps of an object. These
 * requests are signed here as the root key and sent with node:http, outside the record and its recorder.
 *
 * Loads under Node as well as Bun, as the live check does.
 */
import { createHash } from "node:crypto";
import { type IncomingHttpHeaders, request as httpRequest } from "node:http";
import { amzDateOf, signatureV4, type S3SigningKeys } from "../../src/sigv4";

/** A fixture server on 127.0.0.1 over plain HTTP, and its root key pair. */
export interface LiveServer {
  readonly port: number;
  readonly region: string;
  readonly root: S3SigningKeys;
}

interface Answer {
  readonly text: string;
  readonly headers: IncomingHttpHeaders;
}

/** Sends one signed request and answers its headers and its body's text; `query` is encoded and sorted. */
async function send(
  { port, region, root }: LiveServer,
  method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE",
  pathname: string,
  query: string,
  body: Uint8Array,
  extra: Readonly<Record<string, string>> = {},
): Promise<Answer> {
  const amzDate = amzDateOf(new Date());
  const headers = {
    host: `127.0.0.1:${port}`,
    ...extra,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
  };
  const authorization = signatureV4(
    { method, canonicalUri: pathname, canonicalQuery: query, headers, payloadHash: "UNSIGNED-PAYLOAD" },
    root,
    { region, service: "s3", amzDate },
  );
  const { status, ...answered } = await new Promise<Answer & { status: number }>((resolve, reject) => {
    const sent = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: `${pathname}?${query}`,
        headers: { ...headers, authorization, "content-length": String(body.length) },
      },
      (answer) => {
        let read = "";
        answer.setEncoding("utf8");
        answer.on("data", (chunk: string) => {
          read += chunk;
        });
        answer.on("end", () => resolve({ status: answer.statusCode ?? 0, headers: answer.headers, text: read }));
        answer.on("error", reject);
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
  if (status !== 200 && status !== 204) throw new Error(`${method} ${pathname}?${query} answered HTTP ${status}`);
  return answered;
}

/** Starts an upload of `key`, plain letters, digits, slashes and dashes, stores `part` as its part 1, answers its id. */
export async function startUpload(server: LiveServer, bucket: string, key: string, part: Uint8Array): Promise<string> {
  const pathname = `/${bucket}/${key}`;
  const { text: started } = await send(server, "POST", pathname, "uploads=", new Uint8Array());
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(started)?.[1];
  if (uploadId === undefined) throw new Error(`POST ${pathname}?uploads answered no upload id`);
  await send(server, "PUT", pathname, `partNumber=1&uploadId=${encodeURIComponent(uploadId)}`, part);
  return uploadId;
}

/** The mode an object is held under, as the server says it. */
export async function retentionMode(server: LiveServer, bucket: string, key: string): Promise<string> {
  const { text } = await send(server, "GET", `/${bucket}/${key}`, "retention=", new Uint8Array());
  return /<Mode>([^<]+)</.exec(text)?.[1] ?? "not held";
}

/** The SHA-256 the server keeps of an object: of a finished upload that of the checksums of its parts, and their count. */
export async function keptChecksum(server: LiveServer, bucket: string, key: string): Promise<string> {
  const mode = { "x-amz-checksum-mode": "ENABLED" };
  const { headers } = await send(server, "HEAD", `/${bucket}/${key}`, "", new Uint8Array(), mode);
  return String(headers["x-amz-checksum-sha256"] ?? "none");
}

/** Deletes every version of the bucket at `path`, held ones too, and the bucket. */
async function removeHeld(server: LiveServer, path: string): Promise<void> {
  const none = new Uint8Array();
  const { text: listed } = await send(server, "GET", path, "versions=", none);
  for (const [entry] of listed.matchAll(/<(Version|DeleteMarker)>[^]*?<\/\1>/g)) {
    const key = /<Key>([^<]+)</.exec(entry)?.[1];
    const id = /<VersionId>([^<]+)</.exec(entry)?.[1];
    if (key === undefined || id === undefined) throw new Error(`GET ${path}?versions named no version in ${entry}`);
    const bypass = { "x-amz-bypass-governance-retention": "true" };
    // oxlint-disable-next-line no-await-in-loop -- one version after another.
    await send(server, "DELETE", `${path}/${key}`, `versionId=${encodeURIComponent(id)}`, none, bypass);
  }
  await send(server, "DELETE", path, "", none);
}

/**
 * Runs `body` over a new bucket whose objects are held for a day under GOVERNANCE, then deletes every version with the
 * bypass that mode allows the root key, and the bucket. For a server measured to take that bypass: on another the bucket
 * would stay for the day.
 */
export async function withRetentionBucket<T>(server: LiveServer, bucket: string, body: () => Promise<T>): Promise<T> {
  const path = `/${bucket}`;
  await send(server, "PUT", path, "", new Uint8Array(), { "x-amz-bucket-object-lock-enabled": "true" });
  try {
    const rule = new TextEncoder().encode(
      '<ObjectLockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>1</Days></DefaultRetention></Rule></ObjectLockConfiguration>',
    );
    await send(server, "PUT", path, "object-lock=", rule, {
      "content-md5": createHash("md5").update(rule).digest("base64"),
    });
    return await body();
  } finally {
    await removeHeld(server, path);
  }
}
