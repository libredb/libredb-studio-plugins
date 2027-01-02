/**
 * Writes the fixtures the package's tests replay: each archive's answers to every call Studio makes, as the text the
 * archive sent. The calls are those of tests/helpers/every-call.ts, asked through a server of this file that keeps each
 * answer. Every path stands behind one base path there, and the archive's own address is replaced in its answers.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Captured } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { openContext } from "../helpers/served";
import { type Archive, ask } from "./stack";

const BASE_PATH = "/dicom-web";

export async function capture(archive: Archive): Promise<void> {
  const answers = new Map<string, Captured>();
  const own = [`127.0.0.1:${archive.port}${archive.basePath}`, `127.0.0.1:${archive.port}`];
  const recorder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const address = request.url.slice(new URL(request.url).origin.length);
      const answer = await ask(archive, address.slice(BASE_PATH.length));
      const text = await answer.text();
      const body = text
        .replaceAll(own[0] as string, `archive.test${BASE_PATH}`)
        .replaceAll(own[1] as string, "archive.test");
      const target = `${request.method} ${address}`;
      answers.set(target, { target, status: answer.status, body });
      const headers = { "content-type": "application/dicom+json" };
      return new Response(answer.status === 204 ? null : text, { status: answer.status, headers });
    },
  });
  try {
    await everyCall(
      openContext(recorder.port as number, { connection: { authMethod: "none", user: "", password: "" } }),
    );
  } finally {
    await recorder.stop(true);
  }
  const directory = join(import.meta.dir, "..", "fixtures", archive.name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "answers.json"), `${JSON.stringify([...answers.values()], null, 2)}\n`);
}
