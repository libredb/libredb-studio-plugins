/**
 * What each catalog answered to the requests of the package, and the calls those requests come from: the live check
 * makes the calls against a real server and writes the answers down (tests/live/captures.ts), and a test makes them
 * again against the answers.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Answer } from "./catalog-server";
import { callContext, rowsOf, type served } from "./served";

export interface CapturedAnswer {
  readonly status: number;
  readonly type: string;
  readonly body: string;
}

export interface Captured {
  /** The connection the calls were made with, without its address and its secrets. */
  readonly connection: Readonly<Record<string, string>>;
  /** The answers by the method and the target of the request. */
  readonly answers: Readonly<Record<string, CapturedAnswer>>;
}

export const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
export const CAPTURED_PRODUCTS: readonly string[] = readdirSync(FIXTURES)
  .filter((name) => existsSync(path.join(FIXTURES, name, "answers.json")))
  .sort();

export const captured = (product: string): Captured =>
  JSON.parse(readFileSync(path.join(FIXTURES, product, "answers.json"), "utf8")) as Captured;

export const replayed = ({ status, type, body }: CapturedAnswer): Answer => ({
  status,
  headers: { "content-type": type },
  body,
});

const READS = [
  "list",
  "list shop",
  "list shop.eu",
  "list none",
  "list-views shop",
  "describe shop",
  "describe shop.orders",
  "describe shop.big_orders",
  "describe shop.none",
  "schema shop.orders",
  "schema shop.none",
  "spec shop.orders",
  "list-refs shop.orders",
  "snapshots shop.orders",
  "snapshots shop.customers",
  "history shop.orders",
  "properties get table shop.orders",
  "properties get namespace shop",
  "properties get view shop.big_orders",
] as const;

type Served = ReturnType<typeof served>;

/** Every call Studio makes of the package, and what each came to, by its name. */
export async function everyCall(
  provider: Served,
  handle: Awaited<ReturnType<Served["open"]>>["handle"],
): Promise<Record<string, unknown>> {
  const context = callContext();
  const tree = (request: Parameters<NonNullable<NonNullable<Served["objects"]>["tree"]>>[1]) => () =>
    provider.objects?.tree?.(handle, request, context);
  const source = (name: string, kind: string) => () =>
    provider.objects?.source?.(handle, { path: ["shop", name], kind }, context);
  const calls: Record<string, () => Promise<unknown> | undefined> = {
    health: () => provider.health?.(handle, context),
    check: () => provider.testConnection?.check?.(handle, context),
    containers: tree({ action: "containers" }),
    count: tree({ action: "count", container: ["shop"] }),
    tables: tree({ action: "list", container: ["shop"], kind: "table" }),
    columns: tree({ action: "describe", path: ["shop", "orders"], kind: "table" }),
    many: tree({ action: "describeMany", container: ["shop"], kind: "table", limit: 3 }),
    "source of a table": source("orders", "table"),
    "source of a view": source("big_orders", "view"),
    ...Object.fromEntries(
      READS.map((statement) => [
        statement,
        async () => {
          const page = { limit: 500, offset: 0 };
          const answer = await provider.console?.execute?.(handle, { statement, page }, context);
          if (answer === undefined) throw new Error("execute is not served");
          return { rows: await rowsOf(answer), notices: answer.warnings?.map(({ message }) => message) };
        },
      ]),
    ),
  };
  const told: Record<string, unknown> = {};
  for (const [name, work] of Object.entries(calls)) {
    // oxlint-disable-next-line no-await-in-loop -- one call after another, as they are written down.
    told[name] = await (work() ?? Promise.reject(new Error(`${name} is not served`))).catch(
      ({ message }: Error) => message,
    );
  }
  return told;
}
