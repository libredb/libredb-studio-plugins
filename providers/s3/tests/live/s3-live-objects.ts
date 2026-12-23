/**
 * The objects a live row makes for itself and removes again (rows A90, A91 and A94), put and deleted on a fixture server as
 * its root key. They are the writes of someone who is not the package, so these requests are signed here and sent with
 * node:http, outside the record and its recorder. Every key is under `S3_LIVE_PREFIX` of studio-demo, and
 * `withLiveObject` deletes its object whatever its body did, so the run's fingerprint of the buckets is unchanged.
 *
 * Loads under Node as well as Bun, as the live check does.
 */
import { request as httpRequest } from "node:http";
import { amzDateOf, signatureV4 } from "../../src/sigv4";

/** Where a live row's own objects are, in studio-demo. */
export const S3_LIVE_PREFIX = "w154/";

/** A fixture server on 127.0.0.1 over plain HTTP, and its root key pair. */
export interface LiveServer {
  readonly port: number;
  readonly region: string;
  readonly root: { readonly accessKeyId: string; readonly secretAccessKey: string };
}

async function send({ port, region, root }: LiveServer, method: string, key: string, body: Uint8Array): Promise<void> {
  const pathname = `/studio-demo/${S3_LIVE_PREFIX}${key}`;
  const amzDate = amzDateOf(new Date());
  const headers = {
    host: `127.0.0.1:${port}`,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
  };
  const authorization = signatureV4(
    { method, canonicalUri: pathname, canonicalQuery: "", headers, payloadHash: "UNSIGNED-PAYLOAD" },
    root,
    { region, service: "s3", amzDate },
  );
  const status = await new Promise<number>((resolve, reject) => {
    const sent = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: pathname,
        headers: { ...headers, authorization, "content-length": String(body.length) },
      },
      (answer) => {
        answer.on("end", () => resolve(answer.statusCode ?? 0));
        answer.on("error", reject);
        answer.resume();
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
  if (status < 200 || status >= 300) throw new Error(`${method} ${pathname} answered HTTP ${status}`);
}

/** One object of a live row, under its virtual key, with the writes that change it. */
export interface LiveObject {
  readonly path: readonly string[];
  readonly put: (bytes: Uint8Array) => Promise<void>;
  readonly remove: () => Promise<void>;
}

/** Runs `body` over an object that holds `bytes`, and removes the object. `key` is plain letters, digits and dashes. */
export async function withLiveObject<T>(
  server: LiveServer,
  key: string,
  bytes: Uint8Array,
  body: (object: LiveObject) => Promise<T>,
): Promise<T> {
  const object: LiveObject = {
    path: [`studio-demo/${S3_LIVE_PREFIX}${key}`],
    put: (changed) => send(server, "PUT", key, changed),
    remove: () => send(server, "DELETE", key, new Uint8Array()),
  };
  try {
    await object.put(bytes);
    return await body(object);
  } finally {
    await object.remove();
  }
}

/** `size` bytes of an xorshift stream from `seed`, so no range of them is another range's bytes. */
export function liveBytes(size: number, seed: number): Uint8Array {
  const words = new Uint32Array(Math.ceil(size / 4));
  let word = seed;
  for (let at = 0; at < words.length; at++) {
    word ^= word << 13;
    word ^= word >>> 17;
    word ^= word << 5;
    words[at] = word;
  }
  return new Uint8Array(words.buffer, 0, size);
}
