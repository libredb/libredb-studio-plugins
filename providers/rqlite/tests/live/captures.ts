/**
 * The fixtures the tests replay: the package's own calls against a server that hands each request to a real node and
 * writes down what it answers.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Captured, everyCall, FIXTURES, keyOf } from "../helpers/captured";
import { fakeServer, type Handler, LISTS_FUNCTIONS } from "../helpers/fake-server";
import { callContext, openContext, served } from "../helpers/served";
import type { Node } from "./node";
import { PREFIX } from "./stack";

export async function capture(version: string, node: Node): Promise<void> {
  const answers: Record<string, Captured["answers"][string]> = {};
  const keep = async (request: { method: string; address: string; path: string; text: string }) => {
    const { status, headers, text: body } = await node.ask(request.method, request.address, request.text);
    const told = { "x-rqlite-version": String(headers["x-rqlite-version"]) };
    return (answers[keyOf(request)] = { status, headers: told, body: body.replaceAll(PREFIX, "rqlite") });
  };
  const pass: Handler = (request, response) => {
    void keep(request).then(({ status, headers, body }) => response.writeHead(status, headers).end(body));
    return undefined;
  };
  const paths = ["/db/query", "/db/execute", "/status", "/nodes"];
  const server = await fakeServer({ routes: Object.fromEntries(paths.map((path) => [path, pass])) });
  const provider = served();
  const { handle } = await provider.open(openContext(server.port));
  await everyCall(provider, handle);
  await provider.close(handle, callContext());
  await server.close();
  await keep({ method: "POST", address: "/db/query", path: "/db/query", text: JSON.stringify([LISTS_FUNCTIONS]) });
  const pragmas = (await node.query("SELECT name FROM pragma_pragma_list ORDER BY name")).map(([name]) => String(name));
  mkdirSync(FIXTURES, { recursive: true });
  const file = join(FIXTURES, `rqlite-${version}.json`);
  writeFileSync(file, `${JSON.stringify({ answers, pragmas: [...new Set(pragmas)] } satisfies Captured, null, 2)}\n`);
}
