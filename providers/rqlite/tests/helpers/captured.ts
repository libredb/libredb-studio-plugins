/**
 * The answers of real nodes that the tests replay: what the package's own calls asked each release, and what it
 * answered. `rqlite-live.ts --capture` writes them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Answer, type FakeServer, fakeServer, type Recorded } from "./fake-server";
import { callContext, type Handle, run, type Served } from "./served";

export const FIXTURES = join(import.meta.dir, "..", "fixtures");
export const VERSIONS = ["8.43.4", "9.4.5", "10.11.1"] as const;

export interface CapturedAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface Captured {
  readonly answers: Readonly<Record<string, CapturedAnswer>>;
  /** What the server calls its PRAGMAs. */
  readonly pragmas: readonly string[];
}

export const captured = (version: string): Captured =>
  JSON.parse(readFileSync(join(FIXTURES, `rqlite-${version}.json`), "utf8")) as Captured;

export const keyOf = ({ path, text }: Pick<Recorded, "path" | "text">): string => `${path} ${text}`;

/** The statements of the editor whose answers are captured. */
export const STATEMENTS = {
  city: "SELECT * FROM city ORDER BY name = 'Amsterdam' DESC, \"founded on\" DESC",
  undeclared: "SELECT 9007199254740993, 9007199254740992, 1e20, 0.1 + 0.2, x'00ff', NULL, 1.0",
  empty: "SELECT * FROM city WHERE id = 0",
  sameNames: 'SELECT 1 AS a, 2 AS a, 3 AS "a (2)"',
  infinite: "SELECT 9e999 AS x",
  insert: "INSERT INTO country VALUES ('DE', 'Germany'), ('FR', 'France')",
  returning: "UPDATE country SET name = upper(name) WHERE code = 'FR' RETURNING *",
  none: "DELETE FROM country WHERE code = 'XX'",
  create: "CREATE TABLE made(a)",
  constraint: "INSERT INTO country VALUES ('NL', 'again')",
  syntax: "SELCT 1",
  gone: "SELECT * FROM gone",
  parameter: "SELECT ?",
  plan: "EXPLAIN QUERY PLAN SELECT * FROM city WHERE country = 'NL' ORDER BY area",
} as const;

/** Every call of the package once, in an order in which each finds what it needs. Nothing is made of a refusal. */
export async function everyCall(provider: Served, handle: Handle): Promise<void> {
  const ctx = () => callContext();
  const calls: (() => Promise<unknown> | undefined)[] = [
    ...Object.values(STATEMENTS).map((statement) => () => run(provider, handle, statement)),
    () => provider.health(handle, ctx()),
    () => provider.objects?.tree?.(handle, { action: "count", container: [] }, ctx()),
    ...["table", "view", "index", "trigger"].map(
      (kind) => () => provider.objects?.tree?.(handle, { action: "list", container: [], kind }, ctx()),
    ),
    ...[["city"], ["od'd [t]able"], ["notes"]].map(
      (path) => () => provider.objects?.tree?.(handle, { action: "describe", path, kind: "table" }, ctx()),
    ),
    ...[["capitals"], ["broken"]].map(
      (path) => () => provider.objects?.tree?.(handle, { action: "describe", path, kind: "view" }, ctx()),
    ),
    ...["table", "view"].map(
      (kind) => () => provider.objects?.tree?.(handle, { action: "describeMany", container: [], kind }, ctx()),
    ),
    () => provider.objects?.source?.(handle, { path: ["city"], kind: "table" }, ctx()),
    () => provider.objects?.source?.(handle, { path: ["sqlite_autoindex_city_1"], kind: "index" }, ctx()),
    () => provider.objects?.source?.(handle, { path: ["capitals", "through"], kind: "trigger" }, ctx()),
    () => provider.monitoring?.panel?.(handle, { panel: "overview" }, ctx()),
    () => provider.monitoring?.panel?.(handle, { panel: "tables" }, ctx()),
    () => provider.maintenance?.run?.(handle, { operation: "check" }, ctx()),
    () => provider.maintenance?.run?.(handle, { operation: "reindex", target: "city" }, ctx()),
    () => provider.maintenance?.run?.(handle, { operation: "reindex" }, ctx()),
    () => provider.testConnection?.check?.(handle, ctx()),
  ];
  for (const call of calls) {
    // oxlint-disable-next-line no-await-in-loop -- in their order.
    await call()?.catch(() => undefined);
  }
}

/** A server that answers as the release `version` did. */
export async function replay(version: string): Promise<FakeServer> {
  const { answers } = captured(version);
  const answer = (request: Recorded): Answer => {
    const found = answers[keyOf(request)];
    if (found === undefined) throw new Error(`no answer was captured for ${keyOf(request).slice(0, 300)}`);
    return found;
  };
  const paths = ["/db/query", "/db/execute", "/status", "/nodes"];
  return fakeServer({ routes: Object.fromEntries(paths.map((path) => [path, answer])) });
}
