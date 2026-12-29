/**
 * What each release answered to the requests of the package, and the calls those requests come from: the live check
 * makes the calls against a real server and writes the answers down (tests/live/captures.ts), and a test makes them
 * again against the answers.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Recorded } from "./consul-server";
import { callContext, rowsOf, type served } from "./served";

export const CAPTURED_VERSIONS = ["1.21.5", "2.0.4", "2.1.1"] as const;
/** Who asks: a token for a part, one that reads everything, one that writes a part, one nobody knows, and none. */
export const WHO = ["part", "reader", "writer", "unknown", "nobody"] as const;
export type Who = (typeof WHO)[number];

export interface CapturedAnswer {
  readonly status: number;
  /** Those of the headers that the package reads. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The answers by who asked, and by the request. */
export type Captured = Readonly<Record<Who, Readonly<Record<string, CapturedAnswer>>>>;

export const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
export const keyOf = ({ target, text }: Recorded): string => (text === "" ? target : `${target} ${text}`);

export function captured(version: string): Captured {
  return JSON.parse(readFileSync(path.join(FIXTURES, `consul-${version}`, "answers.json"), "utf8")) as Captured;
}

const READS = [
  "kv get app/config",
  "kv get app/none",
  "kv get app/secret/x",
  "kv get odd/a//b",
  "kv get -recurse app/",
  "kv get -recurse odd/",
  "kv get -keys 'odd/a b'",
  "kv get -keys",
  "kv get -keys app/",
  "kv get -keys -separator= app/",
  "catalog datacenters",
  "catalog nodes",
  "catalog services",
  "health service web",
  "health service web-sidecar-proxy",
  "health service none",
  "health checks web",
  "health node n1",
  "health node main",
  "health state critical",
  "health state any",
] as const;

/** Each of these is refused by the server and changes nothing. */
const REFUSED: Partial<Record<Who, readonly string[]>> = {
  part: ["kv put app/text x", "kv delete app/text", "kv delete -recurse app/"],
  writer: [
    "kv put -cas -modify-index=1 app/text x",
    "kv put -cas -modify-index=0 app/text x",
    "kv delete -cas -modify-index=1 app/text",
    "kv put app/secret/x x",
    "kv delete -recurse app/",
    "kv get other/y",
  ],
};

type Served = ReturnType<typeof served>;

/** Every call Studio makes of the package as `who`, and what each came to, by its name. */
export async function everyCall(
  provider: Served,
  handle: Awaited<ReturnType<Served["open"]>>["handle"],
  who: Who,
): Promise<Record<string, unknown>> {
  const told: Record<string, unknown> = {};
  const call = async (name: string, work: () => Promise<unknown> | undefined) => {
    told[name] = await (work() ?? Promise.reject(new Error(`${name} is not served`))).catch(
      ({ message }: Error) => message,
    );
  };
  const context = callContext();
  const calls: Record<string, () => Promise<unknown> | undefined> = {
    ...Object.fromEntries(
      [{}, { pattern: "app/" }].map((under) => [
        `keys ${under.pattern ?? "of the first level"}`,
        () => provider.objects?.keyScan?.(handle, { level: true, cursor: "0", count: 200, ...under }, context),
      ]),
    ),
    "source of a key": () => provider.objects?.source?.(handle, { path: ["app/config"], kind: "key" }, context),
    "source of a node": () => provider.objects?.source?.(handle, { path: ["n1"], kind: "node" }, context),
    count: () => provider.objects?.tree?.(handle, { action: "count", container: [] }, context),
    overview: () => provider.monitoring?.panel?.(handle, { panel: "overview" }, context),
    health: () => provider.health?.(handle, context),
    check: () => provider.testConnection?.check?.(handle, context),
    ...Object.fromEntries(
      [...READS, ...(REFUSED[who] ?? [])].map((statement) => [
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
  for (const [name, work] of Object.entries(calls)) {
    // oxlint-disable-next-line no-await-in-loop -- one call after another, as they are written down.
    await call(name, work);
  }
  return told;
}
