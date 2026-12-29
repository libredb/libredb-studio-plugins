/** What a server is filled with: values of every form, enough records for several parts, and records of much text. */
import { must, type Server } from "./stack";

export const MANY = 5_000;
/** Records whose first part of 250 is larger than one answer may be. */
export const LARGE = 120;
const LARGE_CHARACTERS = 400_000;
const DIMENSION = 64;

const TENANTS = "/api/v2/tenants";
const inDatabase = (database: string, tenant = "default_tenant") => `${TENANTS}/${tenant}/databases/${database}`;

/** An embedding of the record `n`, made of its number, so a search has one nearest record. */
const embeddingOf = (n: number) =>
  Array.from({ length: DIMENSION }, (_, at) => Math.fround(Math.sin(n + at) + n / 100));

/** The metadata of `docs` as it is written, since a parse would change its numbers. The first release has no lists. */
const metadatas = (lists: boolean) =>
  `[{"lang":"en","n":1,"big":9007199254740993,"neg":-9223372036854775808,"f":1.10,"ok":true,"id":"mine"},` +
  `{"lang":"tr","n":2.5${lists ? ',"tags":["a","b"],"longs":[1,9007199254740993]' : ""}},null]`;

/** Makes a collection and answers the path of its records. */
async function make(server: Server, database: string, name: string, more: object = {}): Promise<string> {
  const { id } = (await must(server, `POST ${database}/collections`, { name, ...more })) as { id: string };
  return `${database}/collections/${id}`;
}

export async function seed(server: Server): Promise<void> {
  const main = inDatabase("default_database");
  const docs = await make(server, main, "docs", {
    metadata: { about: "fruit" },
    configuration: { hnsw: { space: "cosine" } },
  });
  await must(
    server,
    `POST ${docs}/add`,
    `{"ids":["a","b/2","\u00fc \\u202e"],"embeddings":[[1,0,0],[0,1,0],[0,0,1.1]],"documents":["red apple","green pear",null],` +
      `"uris":["file:///a",null,null],"metadatas":${metadatas(server.version !== "1.0.0")}}`,
  );
  await make(server, main, "empty");
  await make(server, main, "writes");
  const many = await make(server, main, "many");
  const large = await make(server, main, "large");
  /* oxlint-disable no-await-in-loop -- one request after the other, so the records stand in the order of their ids. */
  for (let from = 0; from < MANY; from += 1_000) {
    const numbers = Array.from({ length: 1_000 }, (_, at) => from + at);
    await must(server, `POST ${many}/add`, {
      ids: numbers.map((n) => `k${n}`),
      embeddings: numbers.map(embeddingOf),
      metadatas: numbers.map((n) => ({ n, even: n % 2 === 0 })),
    });
  }
  const text = "x".repeat(LARGE_CHARACTERS);
  for (let from = 0; from < LARGE; from += 10) {
    await must(server, `POST ${large}/add`, {
      ids: Array.from({ length: 10 }, (_, at) => `l${from + at}`),
      embeddings: Array.from({ length: 10 }, () => [1, 2]),
      documents: Array.from({ length: 10 }, () => text),
    });
  }
  /* oxlint-enable no-await-in-loop */
  await must(server, `POST ${TENANTS}/default_tenant/databases`, { name: "team" });
  const notes = await make(server, inDatabase("team"), "notes");
  await must(server, `POST ${notes}/add`, { ids: ["n1"], embeddings: [[1]], documents: ["a note"] });
  await must(server, `POST ${TENANTS}`, { name: "other-tenant" });
  await must(server, `POST ${TENANTS}/other-tenant/databases`, { name: "elsewhere" });
  await make(server, inDatabase("elsewhere", "other-tenant"), "far");
}
