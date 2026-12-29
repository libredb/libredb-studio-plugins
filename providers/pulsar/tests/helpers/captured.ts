/**
 * What each release answered to the requests of the package, and the calls those requests come from: the live check
 * makes the calls against a real server and writes the answers down (tests/live/captures.ts), and a test makes them
 * again against the answers.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Answer } from "./pulsar-server";
import { callContext, readResult, type served } from "./served";

export const CAPTURED_VERSIONS = ["4.0.15", "4.2.6", "5.0.2"] as const;
export const FIXTURES = path.join(import.meta.dir, "..", "fixtures");

/** An answer as the server wrote it: its body is text, or base64 where its bytes are none. */
export interface CapturedAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text?: string;
  readonly base64?: string;
}
/** By method and path, without the prefix of the admin API. */
export type Captured = Readonly<Record<string, CapturedAnswer>>;

export const keyOf = ({ method, path: asked }: { readonly method: string; readonly path: string }): string =>
  `${method} ${asked.replace("/admin/v2/", "")}`;

export const captured = (version: string): Captured =>
  JSON.parse(readFileSync(path.join(FIXTURES, `pulsar-${version}`, "answers.json"), "utf8")) as Captured;

export const answerOf = ({ status, headers, text, base64 }: CapturedAnswer): Answer => ({
  status,
  headers,
  body: base64 === undefined ? (text ?? "") : Buffer.from(base64, "base64"),
});

const messages = (topic: string, more: object = {}) => ({ messages: { topic: `acme/shop/${topic}`, ...more } });

export const REQUESTS: Readonly<Record<string, object>> = {
  plain: messages("plain"),
  last: messages("plain", { from: "last", limit: 3 }),
  "from a time": messages("plain", { from: { time: "2020-01-01T00:00:00Z" }, limit: 2 }),
  odd: messages("odd"),
  batch: messages("batch"),
  "last of a batch": messages("batch", { from: "last", limit: 2 }),
  chunked: messages("chunked"),
  "chunked and compressed": messages("chunked-lz4"),
  encrypted: messages("encrypted"),
  transactions: messages("txn"),
  "a partition": messages("parts", { partition: 1 }),
  "no partition": messages("parts"),
  "no topic": messages("missing"),
  subscriptions: { subscriptions: { topic: "acme/shop/plain" } },
};

type Provider = ReturnType<typeof served>;

/** Every call Studio makes of the package, and what each came to, by its name. */
export async function everyCall(
  provider: Provider,
  handle: Awaited<ReturnType<Provider["open"]>>["handle"],
): Promise<Record<string, unknown>> {
  const told: Record<string, unknown> = {};
  const call = async (name: string, work: () => Promise<unknown> | undefined) => {
    told[name] = await (work() ?? Promise.reject(new Error(`${name} is not served`))).catch(
      ({ message }: Error) => message,
    );
  };
  const context = callContext();
  const container = ["acme", "shop"];
  const tree = (request: object) => () => provider.objects?.tree?.(handle, request as never, context);
  const source = (name: string, kind: string) => () =>
    provider.objects?.source?.(handle, { path: [...container, name], kind }, context);
  await call("tenants", tree({ action: "containers" }));
  await call("namespaces", tree({ action: "containers", parent: ["acme"] }));
  await call("count", tree({ action: "count", container }));
  await call("topics", tree({ action: "list", container, kind: "topic" }));
  await call("describe", tree({ action: "describe", path: [...container, "plain"], kind: "topic" }));
  await call("source", source("plain", "topic"));
  await call("source of a schema", source("orders-avro", "topic"));
  await call("source of partitions", source("parts", "partitioned_topic"));
  await call("overview", () => provider.monitoring?.panel?.(handle, { panel: "overview" }, context));
  await call("check", () => provider.testConnection?.check?.(handle, context));
  await call("health", () => provider.health?.(handle, context));
  for (const [name, request] of Object.entries(REQUESTS)) {
    const statement = JSON.stringify(request);
    // oxlint-disable-next-line no-await-in-loop -- one call after another, as they are written down.
    await call(name, async () => {
      const answer = await provider.console?.execute?.(handle, { statement, page: { limit: 100, offset: 0 } }, context);
      if (answer === undefined) throw new Error("execute is not served");
      return readResult(answer, 100);
    });
  }
  return told;
}
