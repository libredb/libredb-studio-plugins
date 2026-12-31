/**
 * The fixtures the tests replay: what a real server answers to each request the package makes over the seed, taken by a
 * proxy between the two, and to statements that fail in the ways a user meets. No answer holds a password.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { text as textOf } from "node:stream/consumers";
import type { Captured } from "../helpers/captures";
import { callContext, openContext, readAll, served } from "../helpers/served";
import { READ_KINDS } from "./kinds";
import type { Server, SignIn } from "./stack";

/** Statements the server refuses, whose words a test reads one by one. */
const FAILURES: readonly string[] = [
  "SELECT * FROM shop.nothing",
  "SELECT nope FROM shop.plain",
  "SELECT n FROM nowhere.plain",
  "SELECT\n  1,\n  2 3 4 FROM shop.plain",
  "SELEC 1",
  "SELECT nofunction(1)",
  "SELECT 1 / 0",
  "SELECT 'a'::INT",
  "INSERT INTO shop.plain VALUES ('a', 1)",
  "CREATE TABLE shop.plain (n INT, ts TIMESTAMP TIME INDEX)",
  "CREATE DATABASE shop",
  "EXPLAIN SHOW TABLES",
  "SELECT INTERVAL '1 day'",
];
/** What only a user who may write is let do. */
const REFUSED_TO_READERS: readonly string[] = ["INSERT INTO shop.plain VALUES (9, 'nine', 9)", "SET time_zone = 'UTC'"];

const basic = ({ user, password }: SignIn): string => `Basic ${btoa(`${user}:${password}`)}`;

/** Every request the package makes for the calls of the tree, the panels and a check. */
async function useEverything(port: number, { user, password }: SignIn): Promise<void> {
  const record = served();
  const { handle } = await record.open(
    openContext(port, { connection: { user, password }, policy: { refuseWrites: true } }),
  );
  const tree = async (request: object) => record.objects?.tree?.(handle, request as never, callContext());
  const source = (path: readonly string[], kind: string) =>
    record.objects?.source?.(handle, { path, kind } as never, callContext());
  /* oxlint-disable no-await-in-loop -- one request after the other, so the proxy meets them as a server does. */
  await tree({ action: "containers" });
  for (const database of ["shop", "empty_db", "public"]) await tree({ action: "count", container: [database] });
  for (const kind of ["table", "view", "flow"]) await tree({ action: "list", container: ["shop"], kind });
  for (const kind of ["table", "view"]) await tree({ action: "describeMany", container: ["shop"], kind });
  for (const name of ["cpu", "types", "plain", "a.b", "a:b@c#d"]) {
    await tree({ action: "describe", path: ["shop", name], kind: "table" });
    await source(["shop", name], "table");
  }
  for (const name of ["busy", "busy_named", "broken"]) {
    await tree({ action: "describe", path: ["shop", name], kind: "view" }).catch(() => undefined);
    await source(["shop", name], "view");
  }
  await source(["shop", "cpu_avg"], "flow");
  await tree({ action: "describe", path: ["shop", "nothing"], kind: "table" }).catch(() => undefined);
  await source(["shop", "nothing"], "table");
  for (const panel of ["overview", "tables"]) {
    await record.monitoring?.panel?.(handle, { panel } as never, callContext());
  }
  await record.health(handle, callContext());
  await record.testConnection?.check?.(handle, callContext());
  for (const statement of ["SELECT * FROM shop.types ORDER BY k", "SELECT * FROM shop.plain ORDER BY n"]) {
    await readAll(await record.console.execute(handle, { statement, page: { unlimited: true } }, callContext()));
  }
  /* oxlint-enable no-await-in-loop */
  await record.close(handle, callContext());
}

export async function capture(server: Server): Promise<void> {
  const found = new Map<string, Captured>();
  const readers = basic(server.reader);
  const proxy = createServer(async (request, response) => {
    const { pathname, search, searchParams } = new URL(request.url ?? "", "http://127.0.0.1");
    if (pathname !== "/v1/sql") throw new Error("the package asked for a route this proxy does not know");
    const body = await textOf(request);
    const authorization = request.headers.authorization ?? "";
    // A request may name another host, so the address is written here and never taken from it.
    const answer = await fetch(`http://127.0.0.1:${server.port}/v1/sql${search}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const text = await answer.text();
    const captured = {
      sql: new URLSearchParams(body).get("sql") ?? "",
      ...(authorization === readers ? { as: "reader" as const } : {}),
      ...(searchParams.has("limit") ? { limit: Number(searchParams.get("limit")) } : {}),
    };
    // One is asked for again by another call; the first answer stands.
    const key = JSON.stringify(captured);
    if (!found.has(key)) found.set(key, { ...captured, status: answer.status, text });
    response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "" });
    response.end(text);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as AddressInfo;
  const asked = async (sql: string, who: SignIn = server): Promise<void> => {
    const headers = { authorization: basic(who) };
    const url = `http://127.0.0.1:${port}/v1/sql?db=public&format=greptimedb_v1`;
    await (await fetch(url, { method: "POST", headers, body: new URLSearchParams({ sql }) })).text();
  };
  try {
    await useEverything(port, server);
    /* oxlint-disable no-await-in-loop -- as above. */
    for (const statement of [...READ_KINDS, ...FAILURES]) await asked(statement);
    for (const statement of REFUSED_TO_READERS) await asked(statement, server.reader);
    /* oxlint-enable no-await-in-loop */
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
  const text = `${JSON.stringify([...found.values()], null, 1)}\n`;
  for (const { password } of [server, server.reader]) {
    if (text.includes(password)) throw new Error("an answer holds a password");
  }
  const folder = join(import.meta.dir, "..", "fixtures", `greptimedb-${server.version}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "answers.json"), text);
}
