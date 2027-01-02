/**
 * Writes what each version answers to everything the package asks: the calls are made through a server in between, which
 * hands each request on and keeps its statement and its answer. So the fixtures hold the very statements of the package.
 */
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { withoutMark } from "../../src/mark";
import { callContext, openContext, readAll, served } from "../helpers/served";
import type { Server } from "./stack";

/** Statements of the editor whose answers the tests read: each form of a result, and what is wrong in its own way. */
export const EDITOR: readonly string[] = [
  "select * from ty order by id",
  "select id, v from edits order by id",
  "select 9007199254740993 as big, 1.10::numeric(10, 2) as num, '2024-02-29'::date as day, '12:34:56.789+02'::timetz as clock, '1 year 2 days'::interval as span, ['a', null] as list, 1 as a, 2 as a, 3 as \"__proto__\"",
  "select '1969-12-31T23:59:59.999Z'::timestamptz as early, '9999-12-31'::timestamp as late, null as nothing, 'NaN'::real as nan",
  "select 1 as n where false",
  "explain select * from edits",
  "explain analyze select * from edits",
  "insert into edits (id, v) values (1, 'new')",
  "insert into edits (id, v) values (2, 'new') returning id, v",
  "insert into edits (id, v) values (1, 'again')",
  "delete from parted where d = 'zz'",
  "update edits set v = 'again' where id = 1",
  "create table made (a int)",
  "drop table made",
  "set session search_path = 'odd'",
  "selec 1",
  "select *\nfrom edits\nwhre id = 1",
  "select 1; select 2",
  "select nope from edits",
  "select * from nothere",
  "select * from nowhere.nothere",
  "select nofunc(1)",
  "select 1 / 0",
  "select * from shut",
  "create table edits (a int)",
];

/** Statements a user who may only read is answered with a refusal. */
const OF_READER: readonly string[] = [
  "insert into edits (id) values (3)",
  "create user u2",
  "select * from edits limit 1",
];

export interface Captured {
  /** Who asked: the one who may do nearly everything, one with DQL alone, one with a single table, or a wrong password. */
  readonly as: "owner" | "reader" | "single" | "wrong";
  readonly sql: string;
  readonly args?: readonly unknown[];
  readonly status: number;
  readonly text: string;
}

async function bodyOf(incoming: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of incoming) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

/** Makes every call of the package as `user` through a server that keeps what it answers under `as`. */
async function record(
  target: Server,
  as: Captured["as"],
  user: string,
  password: string,
): Promise<readonly Captured[]> {
  const kept: Captured[] = [];
  const handOn = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const body = await bodyOf(incoming);
    const answer = await fetch(`http://127.0.0.1:${target.port}${incoming.url}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: incoming.headers.authorization ?? "" },
      body,
      // What a statement sets stays with its connection, which the package closes: this server keeps none either.
      keepalive: false,
    });
    const text = await answer.text();
    const { stmt, args } = JSON.parse(body) as { stmt: string; args?: readonly unknown[] };
    kept.push({ as, sql: withoutMark(stmt), ...(args === undefined ? {} : { args }), status: answer.status, text });
    response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "text/plain" });
    response.end(text);
  };
  const between = createServer((incoming, response) => void handOn(incoming, response));
  await new Promise<void>((resolve) => between.listen(0, "127.0.0.1", resolve));
  const record = served();
  /** A call that may be refused, whose answer is kept all the same. */
  const tried = async (work: () => Promise<unknown> | undefined): Promise<void> => {
    try {
      await work();
    } catch {
      // The refusal is what the fixture is for.
    }
  };
  // oxlint-disable no-await-in-loop -- one call after the other, so the fixture has their order.
  try {
    const connection = { user, password };
    const { handle } = await record.open(openContext((between.address() as AddressInfo).port, { connection }));
    const ctx = () => callContext();
    await tried(() => record.health?.(handle, ctx()));
    await tried(() => record.testConnection?.check?.(handle, ctx()));
    await tried(() => record.objects?.tree?.(handle, { action: "containers" }, ctx()));
    for (const schema of ["doc", "MySchema", "odd", "sys"]) {
      const container = [schema];
      await tried(() => record.objects?.tree?.(handle, { action: "count", container }, ctx()));
      for (const kind of ["table", "view", "foreign_table"]) {
        await tried(() => record.objects?.tree?.(handle, { action: "list", container, kind }, ctx()));
      }
    }
    await tried(() =>
      record.objects?.tree?.(handle, { action: "describeMany", container: ["doc"], kind: "table" }, ctx()),
    );
    for (const [path, kind] of SHOWN) {
      await tried(() => record.objects?.tree?.(handle, { action: "describe", path, kind }, ctx()));
      await tried(() => record.objects?.source?.(handle, { path, kind }, ctx()));
    }
    for (const panel of ["overview", "tables"] as const) {
      await tried(() => record.monitoring?.panel?.(handle, { panel }, ctx()));
    }
    await tried(() => record.monitoring?.panel?.(handle, { panel: "activeSessions", limit: 50 }, ctx()));
    for (const statement of as === "owner" ? EDITOR : as === "reader" ? OF_READER : []) {
      const request = { statement, page: { limit: 51, offset: 0 } };
      await tried(async () => readAll(await record.console!.execute(handle, request, ctx())));
    }
    await record.close(handle, ctx());
  } catch {
    // An open that is refused ends here, with the refusal kept.
  } finally {
    between.close();
    between.closeAllConnections();
  }
  // oxlint-enable no-await-in-loop
  return kept;
}

/** The objects whose columns and source are asked for. */
export const SHOWN: readonly (readonly [path: readonly string[], kind: string])[] = [
  [["doc", "ty"], "table"],
  [["doc", "parted"], "table"],
  [["doc", "pair"], "table"],
  [["doc", "shut"], "table"],
  [["doc", "vw"], "view"],
  [["doc", "orphan"], "view"],
  [["doc", "ft"], "foreign_table"],
  [["MySchema", "UPPER"], "table"],
  [["odd", "q'uote"], "table"],
  [["sys", "cluster"], "table"],
  [["doc", "nothere"], "table"],
];

export async function capture(server: Server): Promise<void> {
  const owner = await record(server, "owner", server.user, server.password);
  const others = [
    await record(server, "reader", "reader", "reader-of-the-live-check"),
    await record(server, "single", "single", "single-of-the-live-check"),
    await record(server, "wrong", "reader", "another-password"),
  ];
  // The first answer to a statement is the one that counts.
  const seen = new Set<string>();
  const kept = [...owner, ...others.flat()].filter(({ as, sql, args }) => {
    const key = JSON.stringify([as, sql, args]);
    return !seen.has(key) && seen.add(key);
  });
  const text = `${JSON.stringify(kept, null, 2)}\n`;
  if (text.includes(server.password)) throw new Error("a capture holds the password of the server");
  writeFileSync(join(import.meta.dir, "..", "fixtures", `cratedb-${server.version}.json`), text);
}
