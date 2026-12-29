/** The live check's own hand on a REST server: requests the package never sends, over the runtime's own client. */
import { request } from "node:http";
import type { StoredCell } from "../helpers/hbase-server";

export interface Reply {
  readonly status: number;
  readonly body: string;
}

export interface Server {
  readonly port: number;
  /** Sends one request. An object is sent as JSON. */
  ask(method: string, target: string, body?: unknown): Promise<Reply>;
  /** Writes `cells`, many in one request. One without a time stamp takes the server's clock. */
  put(table: string, cells: Iterable<Written>): Promise<void>;
  /** Every cell of `table`, at most three versions of each, in the server's order. */
  cells(table: string): Promise<StoredCell[]>;
  /** Whether the row is there. */
  has(table: string, row: string | Buffer): Promise<boolean>;
}

export interface Written {
  readonly row: string | Buffer;
  readonly column: string | Buffer;
  readonly value: string | Buffer;
  readonly timestamp?: string;
}

const PER_REQUEST = 5_000;
/** With its namespace, since `version` and `namespaces` are places of the server's own. */
const pathOf = (table: string) => `/${encodeURIComponent(table.includes(":") ? table : `default:${table}`)}`;
const base64 = (bytes: string | Buffer) => Buffer.from(bytes as string).toString("base64");

interface Answered {
  readonly Row: readonly { readonly key: string; readonly Cell: readonly Readonly<Record<string, string>>[] }[];
}

export function serverAt(port: number): Server {
  const ask = (method: string, target: string, body?: unknown): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const text = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
      const headers = {
        accept: "application/json",
        ...(text === undefined
          ? {}
          : { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) }),
      };
      const sent = request({ host: "127.0.0.1", port, method, path: target, headers, agent: false }, (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        answer.on("error", reject);
        answer.on("end", () =>
          resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      });
      sent.on("error", reject);
      sent.end(text);
    });
  const succeeded = async (method: string, target: string, body?: unknown): Promise<string> => {
    const answer = await ask(method, target, body);
    if (answer.status !== 200) throw new Error(`${method} ${target.slice(0, 200)} was answered with ${answer.status}`);
    return answer.body;
  };
  return {
    port,
    ask,
    async put(table, cells) {
      let rows: string[] = [];
      const send = async (): Promise<void> => {
        if (rows.length > 0) await succeeded("PUT", `${pathOf(table)}/any`, `{"Row":[${rows.join(",")}]}`);
        rows = [];
      };
      for (const { row, column, value, timestamp } of cells) {
        const at = timestamp === undefined ? "" : `"timestamp":${timestamp},`;
        rows.push(`{"key":"${base64(row)}","Cell":[{"column":"${base64(column)}",${at}"$":"${base64(value)}"}]}`);
        // oxlint-disable-next-line no-await-in-loop -- one request after another.
        if (rows.length === PER_REQUEST) await send();
      }
      await send();
    },
    async cells(table) {
      const text = await succeeded("GET", `${pathOf(table)}/*?limit=1000000&maxversions=3`);
      // The digits of a time stamp are more than a number of JavaScript holds.
      const { Row } = JSON.parse(text.replaceAll(/"timestamp":(\d+)/g, '"timestamp":"$1"')) as Answered;
      return Row.flatMap(({ key, Cell }) =>
        Cell.map(({ column = "", timestamp = "", $ = "" }) => {
          const name = Buffer.from(column, "base64");
          const colon = name.indexOf(0x3a);
          return {
            row: Buffer.from(key, "base64"),
            family: name.subarray(0, colon),
            qualifier: name.subarray(colon + 1),
            timestamp,
            value: Buffer.from($, "base64"),
          };
        }),
      );
    },
    async has(table, row) {
      const key = Buffer.from(row as string).toString("base64url");
      const { status } = await ask("GET", `${pathOf(table)}/${key}?e=b64url`);
      if (status !== 200 && status !== 404) throw new Error(`a row was answered with ${status}`);
      return status === 200;
    },
  };
}
