/**
 * Writes the fixtures the package's tests replay: a server's answers to every call Studio makes, as the text it sent.
 * The calls are those of tests/helpers/every-call.ts, asked through a server of this file that keeps each answer. Of
 * the metrics it keeps the lines the package reads.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Captured } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { openContext } from "../helpers/served";
import type { Server } from "./stack";

const KEPT = /^dgraph_(?:memory_inuse_bytes|pending_queries_total|disk_(?:free|total)_bytes)\b.*$/gm;

export async function capture(server: Server): Promise<void> {
  const answers: Captured[] = [];
  const recorder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const address = request.url.slice(new URL(request.url).origin.length);
      const sent = await request.text();
      const answer = await fetch(`http://127.0.0.1:${server.port}${address}`, {
        method: request.method,
        headers: { "content-type": request.headers.get("content-type") ?? "text/plain" },
        ...(sent === "" ? {} : { body: sent }),
      });
      const text = await answer.text();
      const body = address.startsWith("/debug/") ? `${text.match(KEPT)?.join("\n")}\n` : text;
      const query = sent === "" ? {} : { query: (JSON.parse(sent) as { query: string }).query };
      answers.push({ target: `${request.method} ${address}`, ...query, status: answer.status, body });
      return new Response(text, { status: answer.status });
    },
  });
  try {
    await everyCall(openContext(recorder.port as number));
  } finally {
    await recorder.stop(true);
  }
  const directory = join(import.meta.dir, "..", "fixtures");
  mkdirSync(directory, { recursive: true });
  // One question is asked more than once, with one answer.
  const kept = new Map(answers.map((each) => [`${each.target} ${each.query}`, each]));
  writeFileSync(join(directory, `dgraph-${server.version}.json`), `${JSON.stringify([...kept.values()], null, 2)}\n`);
}
