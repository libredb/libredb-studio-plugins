/**
 * The fixtures the tests replay: what a real server answers to each request the package makes over the seed, taken by a
 * proxy between the two, and to one statement of every way to answer and to fail. No answer holds a password.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { callContext, openContext, readAll, served } from "../helpers/served";
import type { Server, SignIn } from "./stack";

export interface Captured {
  /** The statement, or the path of what is no statement. */
  readonly sql: string;
  /** Whether the user that asked may change no setting. */
  readonly bare?: true;
  readonly status: number;
  readonly format: string | null;
  readonly text: string;
}

/** Statements whose answers a test reads one by one. */
export const ANSWERS: Readonly<Record<string, string>> = Object.freeze({
  values:
    "SELECT to_int64('-9223372036854775808') AS i64, to_int64(7) AS small, to_uint64('18446744073709551615') AS u64, to_int128('-170141183460469231731687303715884105728') AS i128, to_uint256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS u256, to_float32(0.1) AS f32, to_float64('5e-324') AS f64, nan AS not_a_number, -inf AS below, -0.0 AS zero, true AS yes, null AS nothing, to_decimal64('1.10', 4) AS dec, to_decimal256('1.5', 40) AS dec256, 'q\"\\\\ \\n / <a> ü' AS words, to_date('2024-01-05') AS day, to_datetime64('2024-01-05 10:11:12.345', 3, 'UTC') AS at, to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0') AS id, to_ipv4('10.0.0.1') AS ip, [to_int64(9007199254740993), 1] AS many, (1, 'a') AS pair, map_cast('a', 1, 'b', 2) AS plain_map, map_cast('a', 1, 'a', 2) AS twice_map, [map_cast('b', 1, 'b', 3), map_cast('c', 1)] AS maps, cast('x', 'low_cardinality(nullable(string))') AS low, cast(to_int64(5), 'nullable(int64)') AS maybe, 1, 1",
  "no rows": "SELECT 1 AS x WHERE 0",
  totals: "SELECT dept, count() AS c FROM emp GROUP BY dept WITH TOTALS ORDER BY dept",
  "fails behind rows": "SELECT throw_if(number = 3) AS x FROM numbers(5) SETTINGS max_block_size = 1",
  "other format": "SELECT 1 FORMAT CSV",
  "no table": "SELECT * FROM nowhere",
  "no column": "SELECT 'ü', nope FROM devices",
  syntax: "SELEC 1",
  "syntax behind": "SELECT 'ü' AS a, FROM devices",
  "set outside a session": "SET max_threads = 1",
  "over its time": "SELECT sleep_each_row(1) FROM numbers(9) SETTINGS max_block_size = 1, max_execution_time = 1",
  "over its time waiting": "SELECT device FROM devices SETTINGS query_mode = 'streaming', max_execution_time = 1",
  "unknown setting": "SELECT 1 SETTINGS nope = 1",
});
export const TABLE_FUNCTIONS = "SELECT name FROM system.table_functions ORDER BY name";
const EXPLAINED = [
  "SELECT device FROM devices",
  "SELECT device FROM v_live",
  "SELECT device FROM v_two",
  "SELECT id FROM rnd",
  "SELECT id FROM v_rnd",
  "SELECT raw FROM ext_log",
  "SELECT raw FROM v_ext",
];

const paramsOf = (search: string): Record<string, string> => {
  const {
    query_id: _,
    readonly: __,
    limit: ___,
    offset: ____,
    ...params
  } = Object.fromEntries(new URLSearchParams(search));
  return params;
};

export async function capture(server: Server): Promise<void> {
  const found = new Map<string, Captured>();
  let settings: Readonly<Record<string, string>> = {};
  const proxy = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const sql = Buffer.concat(parts).toString("utf8");
    const { pathname, search } = new URL(request.url ?? "", "http://127.0.0.1");
    if (pathname !== "/" && pathname !== "/proton/info") throw new Error("a path this proxy does not know");
    // A request may name another host, so the address is written here and never taken from it.
    const answer = await fetch(`http://127.0.0.1:${server.port}${pathname}${search}`, {
      method: request.method ?? "GET",
      headers: { authorization: request.headers.authorization ?? "" },
      ...(sql === "" ? {} : { body: sql }),
    });
    const text = await answer.text();
    if (pathname === "/") settings = paramsOf(search);
    const bare = request.headers.authorization === `Basic ${btoa(`${server.bare.user}:${server.bare.password}`)}`;
    const format = answer.headers.get("x-timeplus-format");
    const key = { sql: pathname === "/" ? sql : pathname, ...(bare ? { bare } : {}) };
    found.set(JSON.stringify(key), { ...key, status: answer.status, format, text });
    const id = answer.headers.get("x-timeplus-query-id");
    response.writeHead(answer.status, {
      ...(id === null ? {} : { "x-timeplus-query-id": id }),
      ...(format === null ? {} : { "x-timeplus-format": format }),
    });
    response.end(text);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as AddressInfo;
  const record = served();
  const open = async (connection: SignIn) =>
    (await record.open(openContext(port, { connection: { ...connection } }))).handle;
  try {
    const handle = await open({ user: server.user, password: server.password });
    const tree = async (request: object): Promise<unknown> =>
      record.objects?.tree?.(handle, request as never, callContext());
    /* oxlint-disable no-await-in-loop -- one request after the other, so the proxy meets them as a server does. */
    await tree({ action: "containers" });
    await tree({ action: "count", container: ["default"] });
    for (const kind of ["stream", "external_stream", "view", "materialized_view", "dictionary", "function"]) {
      const { objects } = (await tree({ action: "list", container: ["default"], kind })) as {
        readonly objects: readonly { readonly path: readonly string[] }[];
      };
      if (kind !== "function") await tree({ action: "describeMany", container: ["default"], kind });
      for (const { path } of objects) await record.objects?.source?.(handle, { path, kind }, callContext());
    }
    await tree({ action: "describe", path: ["default", "prices"], kind: "stream" });
    for (const panel of ["overview", "tables", "storage"] as const) {
      await record.monitoring?.panel?.(handle, { panel } as never, callContext());
    }
    for (const panel of ["activeSessions", "slowQueries"] as const) {
      await record.monitoring?.panel?.(handle, { panel, limit: 50 }, callContext());
    }
    await record.health(handle, callContext());
    await record.testConnection?.check?.(handle, callContext());
    const asked = async (sql: string, { user, password }: SignIn, params: Readonly<Record<string, string>>) => {
      const response = await fetch(`http://127.0.0.1:${port}/?${new URLSearchParams(params).toString()}`, {
        method: "POST",
        body: sql,
        headers: { authorization: `Basic ${btoa(`${user}:${password}`)}` },
      });
      await response.text();
    };
    await readAll(
      await record.console.execute(handle, { statement: ANSWERS.values!, page: { unlimited: true } }, callContext()),
    );
    const own = settings;
    for (const statement of [...Object.values(ANSWERS), TABLE_FUNCTIONS]) await asked(statement, server, own);
    for (const statement of EXPLAINED) {
      await asked(`EXPLAIN PIPELINE ${statement}`, server, own);
      await asked(`EXPLAIN SYNTAX ${statement}`, server, own);
    }
    await record.close(handle, callContext());
    const bare = await open(server.bare);
    await asked(ANSWERS.values!, server.bare, { default_format: "JSONCompact" });
    await asked("SELECT device FROM v_live", server.bare, { default_format: "JSONCompact" });
    await record.close(bare, callContext());
    /* oxlint-enable no-await-in-loop */
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
  const text = `${JSON.stringify([...found.values()], null, 1)}\n`;
  for (const { password } of [server, server.bare, server.reader]) {
    if (text.includes(password)) throw new Error("an answer holds a password of the server");
  }
  const folder = join(import.meta.dir, "..", "fixtures", `proton-${server.version}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "answers.json"), text);
}
