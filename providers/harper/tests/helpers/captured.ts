/**
 * The answers of real servers that the tests replay: what the package's own calls asked each release, and what it
 * answered. `harper-live.ts --capture` writes them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Parsed } from "./corpus";
import { type Answer, type FakeServer, fakeServer, type Recorded } from "./fake-server";
import { callContext, type Handle, run, type Served } from "./served";

export const FIXTURES = join(import.meta.dir, "..", "fixtures");
export const VERSIONS = ["5.3.7", "5.4.6"] as const;

export interface CapturedAnswer {
  readonly status: number;
  readonly body: string;
}

export interface Captured {
  /** The answer to each request, by its body. */
  readonly answers: Readonly<Record<string, CapturedAnswer>>;
}

export const captured = (version: string): Captured =>
  JSON.parse(readFileSync(join(FIXTURES, `harper-${version}.json`), "utf8")) as Captured;

/** Texts of the corpus that pass the gate, each with what the parser of the release reads in it. */
export const parsedTexts = (version: string): readonly (readonly [string, Parsed])[] =>
  JSON.parse(readFileSync(join(FIXTURES, `parsed-${version}.json`), "utf8")) as [string, Parsed][];

/** The statements of the editor whose answers are captured. */
export const STATEMENTS = {
  typed: "SELECT * FROM shop.typed",
  dog: "SELECT * FROM shop.dog WHERE age > 1",
  wrongCase: "SELECT ID FROM shop.dog",
  none: "SELECT * FROM shop.dog WHERE id = 'none'",
  count: "SELECT COUNT(*) AS n FROM shop.dog",
  joined: "SELECT d.name, i.price FROM shop.dog AS d INNER JOIN shop.item AS i ON d.age = i.id",
  insert: "INSERT INTO shop.made (id, a) VALUES (1, 'x'), (2, 'y')",
  again: "INSERT INTO shop.made (id, a) VALUES (2, 'z'), (3, 'z')",
  update: "UPDATE shop.made SET a = 'b' WHERE id = 1",
  noUpdate: "UPDATE shop.made SET a = 'b' WHERE id = 99",
  delete: "DELETE FROM shop.made WHERE id = 1",
  gone: "SELECT * FROM shop.gone",
  noDatabase: "SELECT * FROM gone.dog",
  comma: "SELECT d.id FROM shop.dog AS d, shop.item AS i",
  unquoted: "SELECT on FROM shop.item",
} as const;

/** Every call of the package once, in an order in which each finds what it needs. Nothing is made of a refusal. */
export async function everyCall(provider: Served, handle: Handle): Promise<void> {
  const ctx = () => callContext();
  const tree = (request: object) => provider.objects?.tree?.(handle, request as never, ctx());
  const calls: (() => Promise<unknown> | undefined)[] = [
    ...Object.values(STATEMENTS).map((statement) => () => run(provider, handle, statement)),
    () => run(provider, handle, "SELECT * FROM shop.dog", { page: { offset: 2, limit: 2 } }),
    () => provider.health(handle, ctx()),
    () => tree({ action: "containers" }),
    () => tree({ action: "describe", path: ["shop", "item"], kind: "table" }),
    () => tree({ action: "describe", path: ["my data", "a.b c"], kind: "table" }),
    () => provider.objects?.source?.(handle, { path: ["shop", "typed"], kind: "table" }, ctx()),
    () => provider.monitoring?.panel?.(handle, { panel: "overview" }, ctx()),
    () => provider.monitoring?.panel?.(handle, { panel: "tables" }, ctx()),
  ];
  for (const call of calls) {
    // oxlint-disable-next-line no-await-in-loop -- in their order.
    await call()?.catch(() => undefined);
  }
}

/** A server that answers as the release `version` did. */
export async function replay(version: string): Promise<FakeServer> {
  const { answers } = captured(version);
  const answer = ({ text }: Recorded): Answer => {
    const found = answers[text];
    if (found === undefined) throw new Error(`no answer was captured for ${text.slice(0, 300)}`);
    return found;
  };
  const operations = [
    ...["sql", "describe_all", "describe_table", "user_info", "registration_info", "system_information"],
  ];
  return fakeServer({ operations: Object.fromEntries(operations.map((operation) => [operation, answer])) });
}
