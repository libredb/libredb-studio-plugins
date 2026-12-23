/**
 * The unfinished upload row A79 aborts, started on a fixture server as its root key. The package starts none, so these
 * two requests are signed here and sent with node:http, outside the record and its recorder.
 *
 * Loads under Node as well as Bun, as the live check does.
 */
import { request as httpRequest } from "node:http";
import { amzDateOf, signatureV4, type S3SigningKeys } from "../../src/sigv4";

/** A fixture server on 127.0.0.1 over plain HTTP, and its root key pair. */
export interface LiveServer {
  readonly port: number;
  readonly region: string;
  readonly root: S3SigningKeys;
}

/** Sends one signed request and answers its body's text; `query` is encoded and sorted. */
async function send(
  { port, region, root }: LiveServer,
  method: "POST" | "PUT",
  pathname: string,
  query: string,
  body: Uint8Array,
): Promise<string> {
  const amzDate = amzDateOf(new Date());
  const headers = {
    host: `127.0.0.1:${port}`,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
  };
  const authorization = signatureV4(
    { method, canonicalUri: pathname, canonicalQuery: query, headers, payloadHash: "UNSIGNED-PAYLOAD" },
    root,
    { region, service: "s3", amzDate },
  );
  const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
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
        answer.on("end", () => resolve({ status: answer.statusCode ?? 0, text: read }));
        answer.on("error", reject);
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
  if (status !== 200) throw new Error(`${method} ${pathname}?${query} answered HTTP ${status}`);
  return text;
}

/** Starts an upload of `key`, plain letters, digits, slashes and dashes, stores `part` as its part 1, answers its id. */
export async function startUpload(server: LiveServer, bucket: string, key: string, part: Uint8Array): Promise<string> {
  const pathname = `/${bucket}/${key}`;
  const started = await send(server, "POST", pathname, "uploads=", new Uint8Array());
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(started)?.[1];
  if (uploadId === undefined) throw new Error(`POST ${pathname}?uploads answered no upload id`);
  await send(server, "PUT", pathname, `partNumber=1&uploadId=${encodeURIComponent(uploadId)}`, part);
  return uploadId;
}
