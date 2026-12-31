/**
 * What each release answered to the requests of the package, and the calls those requests come from: the live check
 * makes the calls against a real server and writes the answers down (tests/live/captures.ts), and a test makes them
 * again against the answers.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Recorded } from "./hbase-server";
import { callContext, rowsOf, type served } from "./served";

export const CAPTURED_VERSIONS = ["2.5.16", "2.6.7", "3.0.1"] as const;

export interface CapturedAnswer {
  readonly status: number;
  readonly body: string;
}
/** The answers by the request. */
export type Captured = Readonly<Record<string, CapturedAnswer>>;

export const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
export const keyOf = ({ target, text }: Recorded): string => (text === "" ? target : `${target} ${text}`);

export function captured(version: string): Captured {
  return JSON.parse(readFileSync(path.join(FIXTURES, `hbase-${version}`, "answers.json"), "utf8")) as Captured;
}

const COMMANDS = [
  "list",
  "list_namespace",
  "list_namespace_tables 'shop'",
  "list_namespace_tables 'none'",
  "describe 'orders'",
  "describe 'none'",
  "scan 'orders'",
  "scan 'orders', {VERSIONS => 3, ROWPREFIXFILTER => 'r1'}",
  "scan 'orders', {COLUMNS => ['d:amount', 'e'], TIMERANGE => [100, 200], LIMIT => 1}",
  "scan 'orders', {COLUMN => 'none'}",
  "scan 'none'",
  "scan 'resting'",
  `get 'orders', "\\x00\\xFF"`,
  "get 'orders', 'none'",
  "get 'shop:orders', 's1'",
  "put 'work', 'written', 'd:q', '1', 9223372036854775806",
  "get 'work', 'written'",
  "deleteall 'work', 'written', 'd:q'",
  "deleteall 'work', 'written'",
  "put 'orders', 'r1', 'none:q', '1'",
  "put 'resting', 'r', 'd:q', '2'",
  "deleteall 'resting', 'r'",
] as const;

type Served = ReturnType<typeof served>;

/** Every call Studio makes of the package, and what each came to, by its name. */
export async function everyCall(
  provider: Served,
  handle: Awaited<ReturnType<Served["open"]>>["handle"],
): Promise<Record<string, unknown>> {
  const told: Record<string, unknown> = {};
  const context = callContext();
  const tree = (request: object) => () => provider.objects?.tree?.(handle, request as never, context);
  const source = (table: string) => () =>
    provider.objects?.source?.(handle, { path: ["default", table], kind: "table" }, context);
  const calls: Record<string, () => Promise<unknown> | undefined> = {
    containers: tree({ action: "containers" }),
    count: tree({ action: "count", container: ["shop"] }),
    tables: tree({ action: "list", container: ["shop"], kind: "table" }),
    "a table": tree({ action: "describe", path: ["default", "orders"], kind: "table" }),
    "a disabled table": tree({ action: "describe", path: ["default", "resting"], kind: "table" }),
    "every table": tree({ action: "describeMany", container: ["shop"], kind: "table" }),
    "source of a table": source("orders"),
    "source of a split table": source("split"),
    overview: () => provider.monitoring?.panel?.(handle, { panel: "overview" }, context),
    "largest tables": () => provider.monitoring?.panel?.(handle, { panel: "tables" }, context),
    health: () => provider.health?.(handle, context),
    check: () => provider.testConnection?.check?.(handle, context),
    ...Object.fromEntries(
      COMMANDS.map((statement) => [
        statement,
        async () => {
          const page = { limit: 500, offset: 0 };
          const answer = await provider.console?.execute?.(handle, { statement, page }, context);
          if (answer === undefined) throw new Error("execute is not served");
          return rowsOf(answer);
        },
      ]),
    ),
  };
  for (const [name, work] of Object.entries(calls)) {
    // oxlint-disable-next-line no-await-in-loop -- one call after another, as they are written down.
    told[name] = await (work() ?? Promise.reject(new Error(`${name} is not served`))).catch(
      ({ message }: Error) => message,
    );
  }
  return told;
}
