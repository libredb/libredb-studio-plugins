/**
 * What the live check fills a server with, all of it invented: containers, tables and queues with the names, the types
 * and the messages that a reader gets wrong first. What is written here is what the checks count on.
 */
import { gzipSync } from "node:zlib";
import type { Server } from "./stack";
import { escaped, send, write } from "./writer";

/** The entities of `orders`, the blobs of `many`: two thousand five hundred each, so a list of 1,000 goes on twice. */
export const MANY = 2_500;
/** Names of blobs with each sign that means something in an address. */
export const ODD_NAMES: readonly string[] = [
  "with space.txt",
  "plus+sign",
  "percent%41",
  "hash#q?x=1&y",
  "ünïcode/日本.txt",
  "quote'\"<&>.txt",
  "semi;colon,comma",
  "double//slash",
  "trail/",
  "dot./x",
  "a b/c d",
  "tab\tx",
  "~tilde(1)!*'",
  "emoji\u{1F600}",
];
export const PEEKED = 40;

/** Base64 of a text, of bytes that are none, and a word that is base64 by chance. */
export const MESSAGES: readonly (readonly [text: string, decoded: string | undefined])[] = [
  ["plain text <b> & ü", undefined],
  [Buffer.from('{"order": 1, "customer": "é"}').toString("base64"), '{"order": 1, "customer": "é"}'],
  ['{"order": 2}', undefined],
  [Buffer.from([0, 255, 1, 254, 8]).toString("base64"), undefined],
  ["test", undefined],
  ["line\none", undefined],
  ["", undefined],
];

const pathOf = (container: string, name: string): string =>
  `/${escaped(container)}/${name.split("/").map(escaped).join("/")}`;
const xml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Runs `work` for 0 to `count` - 1, eight at a time. */
async function each(count: number, work: (at: number) => Promise<unknown>): Promise<void> {
  const lanes = Array.from({ length: 8 }, async (_, lane) => {
    // oxlint-disable-next-line no-await-in-loop -- one after another in each of the eight lanes.
    for (let at = lane; at < count; at += 8) await work(at);
  });
  await Promise.all(lanes);
}

export async function seed(server: Server): Promise<void> {
  const json = { "content-type": "application/json", prefer: "return-no-content" };
  const container = (name: string, headers = {}) =>
    write(server, "blob", { method: "PUT", path: `/${escaped(name)}`, query: "restype=container", headers });
  const blob = (of: string, name: string, body: string | Buffer, headers = {}) =>
    write(server, "blob", {
      method: "PUT",
      path: pathOf(of, name),
      body,
      headers: { "x-ms-blob-type": "BlockBlob", "content-type": "application/octet-stream", ...headers },
    });
  const queue = (name: string, headers = {}) => write(server, "queue", { method: "PUT", path: `/${name}`, headers });
  const message = (of: string, text: string) =>
    write(server, "queue", {
      method: "POST",
      path: `/${of}/messages`,
      body: `<QueueMessage><MessageText>${xml(text)}</MessageText></QueueMessage>`,
      headers: { "content-type": "application/xml" },
    });
  const table = (TableName: string) =>
    write(server, "table", { method: "POST", path: "/Tables", body: JSON.stringify({ TableName }), headers: json });
  const entity = (of: string, members: object) =>
    write(server, "table", { method: "POST", path: `/${of}`, body: JSON.stringify(members), headers: json });

  await container("trial", { "x-ms-meta-owner": "data-team" });
  await Promise.all(["empty", "$web", "$root", "many", "odd"].map((name) => container(name)));
  await container("open", { "x-ms-blob-public-access": "blob" });
  await blob("trial", "a/1.csv", "id,name\n1,x\n2,ü\n", { "content-type": "text/csv", "x-ms-meta-source": "ledger" });
  await blob("trial", "a/b/2.json", '{"n": 9007199254740993, "s": "é"}', { "content-type": "application/json" });
  await blob("trial", "top.txt", "first version\n", { "content-type": "text/plain; charset=utf-8" });
  await blob("trial", "empty.bin", "");
  await blob("trial", "image.png", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), {
    "content-type": "image/png",
  });
  await blob("trial", "big.bin", Buffer.alloc(5 * 1_048_576, 7));
  await blob("trial", "packed.txt", gzipSync("packed\n"), {
    "content-type": "text/plain",
    "x-ms-blob-content-encoding": "gzip",
  });
  await write(server, "blob", { method: "PUT", path: pathOf("trial", "top.txt"), query: "comp=snapshot" });
  await blob("trial", "top.txt", "second version\n", { "content-type": "text/plain; charset=utf-8" });
  await blob("trial", "cold.txt", "archived\n");
  await write(server, "blob", {
    method: "PUT",
    path: pathOf("trial", "cold.txt"),
    query: "comp=tier",
    headers: { "x-ms-access-tier": "Archive" },
  });
  await write(server, "blob", {
    method: "PUT",
    path: pathOf("trial", "unfinished.bin"),
    query: `comp=block&blockid=${escaped(Buffer.from("0001").toString("base64"))}`,
    body: "part",
    headers: { "content-type": "application/octet-stream" },
  });
  await blob("$root", "r.txt", "root\n");
  await blob("$web", "index.html", "<p>hi</p>", { "content-type": "text/html" });
  await Promise.all(ODD_NAMES.map((name) => blob("odd", name, name)));
  await each(MANY, (at) => blob("many", `n/${String(at).padStart(5, "0")}.txt`, "x"));

  await queue("jobs", { "x-ms-meta-team": "ops" });
  await queue("empty-queue");
  await queue("poison");
  // oxlint-disable-next-line no-await-in-loop -- in their order, which is the queue's.
  for (const [text] of MESSAGES) await message("jobs", text);
  // oxlint-disable-next-line no-await-in-loop -- as above.
  for (let at = 0; at < PEEKED; at += 1) await message("poison", `m${at}`);

  await Promise.all(["types", "orders", "sparse", "emptytable"].map((name) => table(name)));
  await entity("types", {
    PartitionKey: "p",
    RowKey: "all",
    s: "text ü",
    b: true,
    i32: 2_147_483_647,
    d: 1.5,
    "dw@odata.type": "Edm.Double",
    dw: "5.0",
    "i64@odata.type": "Edm.Int64",
    i64: "9223372036854775807",
    "i64s@odata.type": "Edm.Int64",
    i64s: "12",
    "dt@odata.type": "Edm.DateTime",
    dt: "2026-12-31T23:59:59.1234567Z",
    "g@odata.type": "Edm.Guid",
    g: "c9da6455-213d-42c9-9a79-3e9149a57833",
    "bin@odata.type": "Edm.Binary",
    bin: "AAEC/w==",
    "nan@odata.type": "Edm.Double",
    nan: "NaN",
    "inf@odata.type": "Edm.Double",
    inf: "-Infinity",
    json: '{"a":1}',
    empty: "",
  });
  await entity("types", { PartitionKey: "p", RowKey: "mixed", s: 7, other: "x" });
  await entity("types", { PartitionKey: "", RowKey: "", s: "empty keys" });
  await entity("types", { PartitionKey: "it's", RowKey: "ü 日本 %", s: "odd keys" });
  await entity("types", { PartitionKey: "p", RowKey: "proto", constructor: "c", toString: "t", "@x": "at" });
  await each(MANY, (at) =>
    entity("orders", {
      PartitionKey: at % 2 === 0 ? "us" : "eu",
      RowKey: String(at).padStart(6, "0"),
      amount: at * 2.5,
      status: at % 100 === 0 ? "late" : "ok",
      "ref@odata.type": "Edm.Int64",
      ref: String(at),
    }),
  );
  await each(300, (at) => entity("sparse", { PartitionKey: "s", RowKey: String(at).padStart(4, "0"), [`f${at}`]: at }));
}

/** Everything a reader could have changed: each message with the times it was taken, and the number of all else. */
export async function stored(server: Server): Promise<Readonly<Record<string, string>>> {
  const all: Record<string, string> = {};
  const text = async (service: "blob" | "queue" | "table", path: string, query = ""): Promise<string> =>
    (await send(server, service, { path, query })).bytes.toString("utf8");
  const count = (within: string, part: string): number => within.split(part).length - 1;
  for (const name of ["trial", "empty", "open", "%24web", "%24root", "odd"]) {
    // oxlint-disable-next-line no-await-in-loop -- one container after another, in a check of a few seconds.
    const list = await text("blob", `/${name}`, "restype=container&comp=list&include=snapshots%2Cuncommittedblobs");
    all[`container ${name}`] = [...list.matchAll(/<Name>([^<]*)<\/Name>.*?<Etag>([^<]*)</g)].map(String).join();
  }
  for (const name of ["jobs", "empty-queue", "poison"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const shown = await text("queue", `/${name}/messages`, "peekonly=true&numofmessages=32");
    all[`queue ${name}`] = [...shown.matchAll(/<MessageId>([^<]*)<.*?<DequeueCount>([^<]*)</g)].map(String).join();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { headers } = await send(server, "queue", { method: "HEAD", path: `/${name}`, query: "comp=metadata" });
    all[`messages of ${name}`] = String(headers["x-ms-approximate-messages-count"]);
  }
  for (const name of ["types", "sparse", "emptytable"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const entities = await text("table", `/${name}()`);
    all[`table ${name}`] = `${count(entities, '"RowKey"')} ${entities.length}`;
  }
  return all;
}
