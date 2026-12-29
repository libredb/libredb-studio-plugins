/**
 * The fixtures the tests replay: what a real server answers to each request the package makes over the seed, taken by a
 * proxy between the two, and to one statement of every kind and every way to fail. The marks of the runs are taken off,
 * and no answer holds the password.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { callContext, openContext, readAll, served } from "../helpers/served";
import { KINDS } from "./kinds";
import type { Server } from "./stack";

export interface Captured {
  readonly route: string;
  readonly sql?: string;
  readonly limit?: string;
  readonly status: number;
  readonly text: string;
}

const ROUTES: Readonly<Record<string, string>> = {
  "/settings": "settings",
  "/exec": "exec",
  "/api/v1/sql/validate": "validate",
};

/** Statements whose answers a test reads one by one. */
const FAILURES: Readonly<Record<string, string>> = Object.freeze({
  "no table": "select * from none",
  "no column": "select 'ü', nope from plain",
  syntax: "selct 1",
  "wrong value": "insert into plain values ('a', 1)",
  "inside a row": "select x, lpad('', (case when x = 3 then 2000000 else 2 end)::int, 'x') a from long_sequence(5)",
  "before a first cell":
    "select lpad('', (case when x = 3 then 2000000 else 2 end)::int, 'x') a, x from long_sequence(5)",
  "a value that cannot be computed": "select x, (x * 400)::decimal(3,1) d from long_sequence(5)",
});

export async function capture(server: Server, liveViews: boolean): Promise<void> {
  const found = new Map<string, Captured>();
  const proxy = createServer(async (request, response) => {
    const { pathname, search, searchParams } = new URL(request.url ?? "", "http://127.0.0.1");
    const path = Object.keys(ROUTES).find((known) => known === pathname);
    if (path === undefined) throw new Error("the package asked for a route this proxy does not know");
    // A request may name another host, so the address is written here and never taken from it.
    const url = `http://127.0.0.1:${server.port}${path}${search}`;
    const headers = { authorization: request.headers.authorization ?? "" };
    const [status, text, type] = await fetch(url, { headers }).then(
      async (answer) => [answer.status, await answer.text(), answer.headers.get("content-type") ?? ""] as const,
      // An answer whose first rows fail has two heads, which no client reads.
      () => [0, "", ""] as const,
    );
    const sql = searchParams.get("query")?.replace(/^\/\* libredb-[0-9a-f]{16} \*\/ /, "");
    const limit = searchParams.get("limit") ?? undefined;
    const route = ROUTES[path]!;
    const captured = { route, ...(sql === undefined ? {} : { sql }), ...(limit === undefined ? {} : { limit }) };
    const unmarked = text.replaceAll(/\/\* libredb-[0-9a-f]{16} \*\/ /g, "");
    found.set(JSON.stringify(captured), { ...captured, status, text: unmarked });
    if (status === 0) return void response.destroy();
    response.writeHead(status, { "content-type": type });
    response.end(text);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as AddressInfo;
  try {
    const { user, password } = server;
    const record = served();
    const { handle } = await record.open(openContext(port, { connection: { user, password } }));
    const tree = async (request: object): Promise<unknown> =>
      record.objects?.tree?.(handle, request as never, callContext());
    /* oxlint-disable no-await-in-loop -- one request after the other, so the proxy meets them as a server does. */
    await tree({ action: "count", container: [] });
    const objects: readonly (readonly [string, string])[] = [
      ["table", "trades"],
      ["table", "plain"],
      ["table", "types"],
      ["table", "we ird.name"],
      ["view", "btc"],
      ["view", "broken"],
      ["materialized_view", "trades_1h"],
      ...(liveViews ? [["live_view", "lv"] as const] : []),
    ];
    for (const kind of ["table", "view", "materialized_view", "live_view"]) {
      await tree({ action: "list", container: [], kind });
      await tree({ action: "describeMany", container: [], kind });
    }
    for (const [kind, name] of objects) {
      await tree({ action: "describe", path: [name], kind }).catch(() => undefined);
      await record.objects?.source?.(handle, { path: [name], kind }, callContext());
    }
    for (const panel of ["overview", "tables"] as const) {
      await record.monitoring?.panel?.(handle, { panel } as never, callContext());
    }
    await record.monitoring?.panel?.(handle, { panel: "activeSessions", limit: 50 }, callContext());
    await record.testConnection?.check?.(handle, callContext());
    for (const statement of ["select * from types", "select * from plain", "types"]) {
      await readAll(await record.console.execute(handle, { statement, page: { unlimited: true } }, callContext()));
    }
    await record.close(handle, callContext());
    const authorization = `Basic ${btoa(`${user}:${password}`)}`;
    const asked = async (path: string, query: string): Promise<void> => {
      const url = `http://127.0.0.1:${port}${path}?${new URLSearchParams({ query }).toString()}`;
      await fetch(url, { headers: { authorization } }).then(
        (answer) => answer.text(),
        () => "",
      );
    };
    for (const statement of KINDS) await asked("/api/v1/sql/validate", statement);
    for (const statement of Object.values(FAILURES)) await asked("/exec", statement);
    await asked("/exec", "SELECT DISTINCT name FROM functions() LIMIT 5001");
    /* oxlint-enable no-await-in-loop */
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
  const text = `${JSON.stringify([...found.values()], null, 1)}\n`;
  if (text.includes(server.password)) throw new Error("an answer holds the password");
  const folder = join(import.meta.dir, "..", "fixtures", `questdb-${server.version}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "answers.json"), text);
}
