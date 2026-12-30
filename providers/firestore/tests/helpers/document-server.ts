/**
 * A Firestore over a local HTTP server whose answers a test writes itself, a piece at a time where it wants to, and the
 * served record connected to it over the SDK's own transport.
 */
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { encodedRowBytes, type ExecuteAnswer, type ResultSource, type RowBatch } from "@libredb/provider-sdk/calls";
import { ENV } from "../../src/constants";
import { fakeSeams } from "./firestore-seams";
import { type ServedProvider, servedProvider } from "./served";

export const PROJECT = "demo-libredb";
const ROOT = `projects/${PROJECT}/databases/(default)/documents`;
const TIME = "2026-10-12T00:00:00.000000Z";

export const documentName = (path: string): string => `${ROOT}/${path}`;

export const document = (path: string, fields: Record<string, unknown> = {}) => ({
  name: documentName(path),
  fields,
  createTime: TIME,
  updateTime: TIME,
});

export const text = (value: string) => ({ stringValue: value });
/** An element of a query's answer. */
export const row = (path: string, fields?: Record<string, unknown>) => ({
  document: document(path, fields),
  readTime: TIME,
});

export interface Asked {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

export type Answering = (response: ServerResponse, asked: Asked) => void | Promise<void>;

/** Writes the answer `value` as Firestore does, each value on lines of its own. */
export const answerJson = (response: ServerResponse, value: unknown): void => {
  response.end(JSON.stringify(value, null, 2));
};

export interface DocumentServer {
  readonly provider: ServedProvider;
  /** Every request but the ones of the open. */
  readonly asked: Asked[];
  close(): Promise<void>;
}

/** A connected provider whose documents `answering` answers. */
export async function documentServer(answering: Answering): Promise<DocumentServer> {
  const asked: Asked[] = [];
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      const path = request.url ?? "";
      if (path.endsWith(":listCollectionIds")) {
        answerJson(response, { collectionIds: ["c"] });
        return;
      }
      const sent = Buffer.concat(parts).toString("utf8");
      const one = { path, body: sent === "" ? {} : (JSON.parse(sent) as Record<string, unknown>) };
      asked.push(one);
      void answering(response, one);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const provider = servedProvider(
    { connection: { database: PROJECT }, queryTimeout: 30_000 },
    { env: fakeSeams({ env: { [ENV.emulatorHost]: `127.0.0.1:${port}` } }).env },
  );
  await provider.connect();
  return {
    provider,
    asked,
    async close() {
      await provider.disconnect();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The answer to the editor's statement, its rows not read yet. */
export async function executed(
  provider: ServedProvider,
  statement: string,
  runId?: string,
): Promise<{ readonly answer: ExecuteAnswer; readonly source: ResultSource }> {
  const answer = await provider.record.console.execute(
    provider.handle(),
    { statement, page: { unlimited: true }, ...(runId === undefined ? {} : { runId }) },
    provider.context(),
  );
  return { answer, source: answer.results[0] as ResultSource };
}

/** A sparse row's missing member is measured as null, as Studio's host measures it. */
const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => (cell === undefined ? null : cell)));

export const nextOf = (source: ResultSource, maxRows = 1_000): Promise<RowBatch> =>
  source.next({ maxRows, maxBytes: 1024 * 1024, measure, readsNextRowBytes: true });

/** Everything there is to read of `source`, and what its close says. */
export async function readToEnd(source: ResultSource) {
  const names = source.columns.map(({ name }) => name);
  const types = new Map(source.columns.map(({ name, type }) => [name, type]));
  const rows: (readonly unknown[])[] = [];
  const batches: RowBatch[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as the host asks for them.
    const batch = await nextOf(source);
    for (const { name, type } of batch.newColumns ?? []) {
      names.push(name);
      types.set(name, type);
    }
    rows.push(...batch.rows);
    batches.push(batch);
    done = batch.done;
  }
  const end = (await source.close()) ?? {};
  const keyed: Record<string, unknown>[] = rows.map((cells) =>
    Object.fromEntries(names.flatMap((name, at) => (cells[at] === undefined ? [] : [[name, cells[at]]]))),
  );
  return { names, types, rows: keyed, batches, end };
}
