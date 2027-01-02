/**
 * Writes the fixtures the package's tests replay: each archive's answers to every call Studio makes, as the text the
 * archive sent, and what it says where it refuses or where something else of it answers. The calls are those of
 * tests/helpers/every-call.ts, asked through a server of this file that keeps each answer. Every path stands behind one base path there, and the archive's own address is replaced in its answers.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Captured } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { openContext } from "../helpers/served";
import { type Archive, ask } from "./stack";

const BASE_PATH = "/dicom-web";

const INSTANCE = "/studies/2.25.7000.1/series/2.25.7000.1.1/instances/2.25.7000.1.1.1";
/** Requests behind the base path that neither archive serves. */
const REFUSED = [
  ...["/nothing", "/workitems", "/studies/2.25.4711/metadata", "/studies?limit=none", "/studies?fuzzymatching=perhaps"],
  ...["/studies/2.25.7000.1/rendered", `${INSTANCE}/frames/99`, `${INSTANCE}/frames/none`],
];
/** What answers elsewhere: an interface of the archive that is not the one of images. */
const OTHERS: Readonly<Record<string, readonly string[]>> = {
  orthanc: ["/system", "/plugins/dicom-web", "/tools"],
  dcm4chee: ["/dcm4chee-arc/aes", "/dcm4chee-arc/aets", "/dcm4chee-arc/queue"],
};

export async function capture(archive: Archive): Promise<void> {
  const answers = new Map<string, Captured>();
  const own = [`127.0.0.1:${archive.port}${archive.basePath}`, `127.0.0.1:${archive.port}`];
  const withoutOwn = (text: string): string =>
    text.replaceAll(own[0] as string, `archive.test${BASE_PATH}`).replaceAll(own[1] as string, "archive.test");
  const recorder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const address = request.url.slice(new URL(request.url).origin.length);
      const answer = await ask(archive, address.slice(BASE_PATH.length));
      const text = await answer.text();
      const target = `${request.method} ${address}`;
      answers.set(target, { target, status: answer.status, body: withoutOwn(text) });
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
  const write = (name: string, captured: readonly Captured[]): void =>
    writeFileSync(join(directory, name), `${JSON.stringify(captured, null, 2)}\n`);
  write("answers.json", [...answers.values()]);
  const others = [
    ...REFUSED.map((target) => ({ target, atRoot: false })),
    ...(OTHERS[archive.mode] ?? []).map((target) => ({ target, atRoot: true })),
  ].map(async ({ target, atRoot }): Promise<Captured> => {
    const answer = await ask(archive, target, {}, atRoot);
    return { target: `GET ${target}`, status: answer.status, body: withoutOwn(await answer.text()) };
  });
  write("others.json", await Promise.all(others));
}
