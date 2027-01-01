/**
 * The fixtures the tests replay: the package's own calls against a server that hands each request to a real catalog and
 * writes down what it answers. Every key and every id of the run is replaced by a word that names nothing.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CapturedAnswer, everyCall, FIXTURES } from "../helpers/captured";
import { catalogServer } from "../helpers/catalog-server";
import { callContext, openContext, served } from "../helpers/served";
import { type Admin, factsOf, send } from "./admin";
import type { Stack } from "./stack";

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
const NO_UUID = "00000000-0000-4000-8000-000000000000";
const KEY_NAME = /secret|token|access-key|session|password|credential|sas/i;
const PLAIN_VALUE = /^(?:true|false|\d+|planted-.*)$/;

/** `value` with the words that are good for something taken out. */
function scrubbed(value: unknown, words: readonly string[], name = ""): unknown {
  if (typeof value === "string") {
    if (KEY_NAME.test(name) && !name.startsWith("next-page") && value !== "" && !PLAIN_VALUE.test(value)) {
      return "removed-by-the-capture";
    }
    return words.reduce((text, word) => text.replaceAll(word, "removed"), value).replaceAll(UUID, NO_UUID);
  }
  if (Array.isArray(value)) return value.map((each) => scrubbed(each, words, name));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([own, each]) => [own, scrubbed(each, words, own)]));
}

const DIGITS = /("(?:[^"\\]|\\.)*")|-?\d{16,}/g;

export async function capture({ product, port, root, reader, store, client }: Stack, admin: Admin): Promise<void> {
  const { base, warehouse } = factsOf(product);
  const connection = {
    ...(base === "" ? {} : { apiPath: base }),
    ...(warehouse === undefined ? {} : { warehouse }),
    schema: "shop",
  };
  const words = [root, reader, store, client].flatMap(({ id, secret }) => [id, secret]);
  const answers: Record<string, CapturedAnswer> = {};
  const server = await catalogServer();
  server.take = async ({ method, target }) => {
    const path = target.slice(method.length + 1);
    const { status, text } = await send(port, method, path, { headers: admin.headers });
    let body = words.reduce((all, word) => all.replaceAll(word, "removed"), text).slice(0, 2_000);
    let type = "text/plain";
    try {
      // The digits a double cannot hold stand as they came, between marks that are taken away below.
      const marked = text.replaceAll(DIGITS, (each, quoted) => (quoted === undefined ? `"#${each}#"` : each));
      body = JSON.stringify(scrubbed(JSON.parse(marked), words)).replaceAll(/"#(-?\d+)#"/g, "$1");
      type = "application/json";
    } catch {
      // No JSON.
    }
    answers[target.replaceAll(UUID, NO_UUID)] = { status, type, body };
    return { status, headers: { "content-type": type === "text/plain" ? type : "application/json" }, body: text };
  };
  const provider = served();
  const { handle } = await provider.open(openContext(server.port, { connection }));
  await everyCall(provider, handle);
  await provider.close(handle, callContext());
  // The tree without a namespace set, which asks for other lists.
  const { schema: _, ...everything } = connection;
  const whole = await provider.open(openContext(server.port, { connection: everything }));
  await provider.objects?.tree?.(whole.handle, { action: "containers" }, callContext());
  await provider.close(whole.handle, callContext());
  await server.close();
  const directory = join(FIXTURES, product);
  mkdirSync(directory, { recursive: true });
  const text = JSON.stringify({ connection, answers }, null, 1);
  writeFileSync(join(directory, "answers.json"), `${text}\n`);
}
