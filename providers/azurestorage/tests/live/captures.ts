/**
 * The answers the tests replay: each asked of the seeded server with the package's own addresses, signed by writer.ts,
 * and written as it came, without the headers that differ from run to run.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AzureRequest, targetOf } from "../../src/requests";
import type { Server } from "./stack";
import { accountSas, type Call, escaped, resourceSas, send } from "./writer";

export const FIXTURE = join(import.meta.dir, "../fixtures/azurite-3.38.0.json");

const NO_KEY = Buffer.alloc(64, 1).toString("base64");
const trial = "trial";
const everything = ["snapshots", "versions", "deleted", "metadata", "uncommittedblobs"];

type Asked = readonly [request: AzureRequest, signIn?: Pick<Call, "key" | "sas">];
const REQUESTS: Readonly<Record<string, Asked>> = {
  containers: [{ row: "containers", count: 5_000 }],
  "containers, a page": [{ row: "containers", count: 2 }],
  container: [{ row: "container", container: trial }],
  "container of the public": [{ row: "container", container: "open" }],
  blobs: [{ row: "blobs", container: trial, count: 1_000 }],
  "blobs with everything": [{ row: "blobs", container: trial, count: 1_000, include: everything }],
  "blobs, a level": [{ row: "blobs", container: trial, count: 500, delimiter: "/" }],
  "blobs, odd names": [{ row: "blobs", container: "odd", count: 1_000 }],
  "blobs, a page": [{ row: "blobs", container: "many", count: 3, prefix: "n/0010" }],
  "blobs, none": [{ row: "blobs", container: "empty", count: 1_000 }],
  blob: [{ row: "blob", container: trial, blob: "a/1.csv" }],
  "blob, archived": [{ row: "blob", container: trial, blob: "cold.txt" }],
  "blob, empty": [{ row: "blob", container: trial, blob: "empty.bin" }],
  "blob, packed": [{ row: "blob", container: trial, blob: "packed.txt" }],
  accountInformation: [{ row: "accountInformation" }],
  tables: [{ row: "tables", count: 1_000 }],
  "tables, a page": [{ row: "tables", count: 2 }],
  entities: [{ row: "entities", table: "types", count: 1_000 }],
  "entities, a page": [{ row: "entities", table: "orders", count: 3 }],
  "entities, two properties": [{ row: "entities", table: "orders", count: 2, select: ["RowKey", "ref"] }],
  "entities, none": [{ row: "entities", table: "orders", count: 1_000, filter: "amount eq 'x'" }],
  queues: [{ row: "queues", count: 5_000 }],
  queue: [{ row: "queue", queue: "jobs" }],
  peek: [{ row: "peek", queue: "jobs", count: 32 }],
  "peek, none": [{ row: "peek", queue: "empty-queue", count: 32 }],
  "wrong key for blobs": [{ row: "containers", count: 1 }, { key: NO_KEY }],
  "wrong key for tables": [{ row: "tables", count: 1 }, { key: NO_KEY }],
  "wrong key for queues": [{ row: "queues", count: 1 }, { key: NO_KEY }],
  "no right to list": [{ row: "containers", count: 1 }, { sas: accountSas({ sp: "r" }) }],
  "no right to the service": [{ row: "tables", count: 1 }, { sas: accountSas({ ss: "b" }) }],
  "no right to the kind": [{ row: "containers", count: 1 }, { sas: accountSas({ srt: "co" }) }],
  "no right to the container": [{ row: "container", container: trial }, { sas: resourceSas("container", trial, "rl") }],
  "no container": [{ row: "blobs", container: "nothere", count: 1 }],
  "no blob": [{ row: "blob", container: trial, blob: "nothere" }],
  "no table": [{ row: "entities", table: "nothere", count: 1 }],
  "no queue": [{ row: "peek", queue: "nothere", count: 1 }],
  "a filter nobody reads": [{ row: "entities", table: "orders", count: 1, filter: "amount ==" }],
  "an include nobody knows": [{ row: "blobs", container: trial, count: 1, include: ["nothing"] }],
  "bytes of another state": [{ row: "bytes", container: trial, blob: "a/1.csv", from: 0, to: 3, etag: "0x0000000000" }],
};

/** Headers of each answer that say when or which, and not what. */
const LEFT_OUT = new Set([
  ...["date", "connection", "keep-alive", "transfer-encoding"],
  ...["x-ms-request-id", "x-ms-client-request-id"],
]);

export async function capture(server: Server): Promise<void> {
  const answers: Record<string, object> = {};
  const ask = async (name: string, request: AzureRequest, signIn: Pick<Call, "key" | "sas"> = {}) => {
    const { service, method, path, query, headers } = targetOf(request, "");
    const answer = await send(server, service, { method, path, query, headers, ...signIn });
    answers[name] = {
      request,
      status: answer.status,
      headers: Object.fromEntries(Object.entries(answer.headers).filter(([each]) => !LEFT_OUT.has(each))),
      // A range is given as base64, since a text would lose its bytes.
      ...(request.row === "bytes" && answer.status < 300
        ? { base64: answer.bytes.toString("base64") }
        : { body: answer.bytes.toString("utf8") }),
    };
    return answer;
  };
  // oxlint-disable-next-line no-await-in-loop -- one after another, in the order they are written.
  for (const [name, [request, signIn]] of Object.entries(REQUESTS)) await ask(name, request, signIn);
  for (const [blob, name] of [
    ["a/1.csv", "bytes"],
    ["cold.txt", "bytes of the archive"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { headers } = await send(server, "blob", {
      method: "HEAD",
      path: `/${trial}/${blob.split("/").map(escaped).join("/")}`,
    });
    const etag = String(headers.etag).replaceAll('"', "");
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await ask(name, { row: "bytes", container: trial, blob, from: 0, to: 5, etag });
  }
  writeFileSync(FIXTURE, `${JSON.stringify(answers, null, 2)}\n`);
}
