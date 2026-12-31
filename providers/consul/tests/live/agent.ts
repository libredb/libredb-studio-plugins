/** The live check's own hand on an agent: requests the package never sends, over the runtime's own client. */
import { request } from "node:http";

export interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Buffer;
}

export interface Agent {
  readonly port: number;
  /** Sends one request. An object is sent as JSON. */
  ask(method: string, target: string, body?: unknown): Promise<Reply>;
  /** The JSON of an answer that has to be a success. */
  json<Body>(method: string, target: string, body?: unknown): Promise<Body>;
  /** Every key with its value, its flags and its indexes, as one text. */
  stored(): Promise<string>;
  /** Writes `keys`, many in one transaction. */
  put(keys: Iterable<readonly [key: string, value: string | Buffer, flags?: string]>): Promise<void>;
  /** The bytes of a key, or undefined where it is not there. */
  value(key: string): Promise<string | undefined>;
  delete(prefix: string): Promise<void>;
}

const PER_TRANSACTION = 128;
const MOST_BYTES = 350_000;

export function agentAt(port: number, token = ""): Agent {
  const ask = (method: string, target: string, body?: unknown): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const text = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
      const headers = {
        ...(token === "" ? {} : { "x-consul-token": token }),
        ...(text === undefined ? {} : { "content-length": String(Buffer.byteLength(text)) }),
      };
      const sent = request({ host: "127.0.0.1", port, method, path: target, headers, agent: false }, (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        answer.on("error", reject);
        answer.on("end", () =>
          resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: Buffer.concat(chunks) }),
        );
      });
      sent.on("error", reject);
      sent.end(text);
    });
  const json = async <Body>(method: string, target: string, body?: unknown): Promise<Body> => {
    const answer = await ask(method, target, body);
    if (answer.status !== 200) {
      throw new Error(`${method} ${target} was answered with ${answer.status}: ${String(answer.body).slice(0, 300)}`);
    }
    return JSON.parse(String(answer.body)) as Body;
  };
  return {
    port,
    ask,
    json,
    async stored() {
      return JSON.stringify(await json<unknown>("GET", "/v1/kv/?recurse"));
    },
    async put(keys) {
      let operations: string[] = [];
      let bytes = 0;
      const send = async (): Promise<void> => {
        if (operations.length > 0) await json("PUT", "/v1/txn", `[${operations.join(",")}]`);
        [operations, bytes] = [[], 0];
      };
      for (const [key, value, flags = "0"] of keys) {
        const data = Buffer.from(value as string);
        // oxlint-disable-next-line no-await-in-loop -- one transaction after another.
        if (operations.length >= PER_TRANSACTION || bytes + data.length > MOST_BYTES) await send();
        operations.push(
          `{"KV":{"Verb":"set","Key":${JSON.stringify(key)},"Value":"${data.toString("base64")}","Flags":${flags}}}`,
        );
        bytes += data.length;
      }
      await send();
    },
    async value(key) {
      const [result] = (
        await json<{ Results: { KV: { Value: string | null; ModifyIndex: number } }[] }>("PUT", "/v1/txn", [
          { KV: { Verb: "get-or-empty", Key: key } },
        ])
      ).Results;
      if (result === undefined || result.KV.ModifyIndex === 0) return undefined;
      return Buffer.from(result.KV.Value ?? "", "base64").toString("utf8");
    },
    async delete(prefix) {
      await json("PUT", "/v1/txn", [{ KV: { Verb: "delete-tree", Key: prefix } }]);
    },
  };
}
