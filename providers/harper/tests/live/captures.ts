/**
 * The fixtures the tests replay: the package's own calls against a server that hands each request to a real one and
 * writes down what it answers, and what that server's own SQL parser reads in the texts of the corpus.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Captured, everyCall, FIXTURES } from "../helpers/captured";
import { corpus, differences, type Parsed, passed } from "../helpers/corpus";
import { fakeServer, type Handler } from "../helpers/fake-server";
import { callContext, openContext, served } from "../helpers/served";
import type { Server } from "./server";
import { runInside } from "./stack";

const write = (name: string, text: string): void => {
  mkdirSync(FIXTURES, { recursive: true });
  writeFileSync(join(FIXTURES, name), text);
};

/** The figures of the server alone: what the machine of the run is like stands in no fixture. */
function ofTheServer(body: string): string {
  const { system, time, memory } = JSON.parse(body) as Record<"system" | "time" | "memory", Record<string, unknown>>;
  return JSON.stringify({
    system: { node_version: system.node_version },
    time: { process_uptime: time.process_uptime },
    memory: { rss: memory.rss },
  });
}

export async function capture(version: string, server: Server): Promise<void> {
  const answers: Record<string, Captured["answers"][string]> = {};
  const pass: Handler = ({ text }, response) => {
    void server.ask(text).then(({ status, text: body }) => {
      const kept = text.includes('"system_information"') ? ofTheServer(body) : body;
      answers[text] = { status, body: kept };
      response.writeHead(status).end(kept);
    });
    return undefined;
  };
  const operations = ["sql", "describe_all", "describe_table", "user_info", "registration_info", "system_information"];
  const between = await fakeServer({ operations: Object.fromEntries(operations.map((each) => [each, pass])) });
  const provider = served();
  const { handle } = await provider.open(openContext(between.port));
  await everyCall(provider, handle);
  await provider.close(handle, callContext());
  await between.close();
  write(`harper-${version}.json`, `${JSON.stringify({ answers } satisfies Captured, null, 2)}\n`);
}

/** How many texts of the corpus are held against the parser, and how many of them the unit test keeps. */
const TEXTS = 500_000;
const KEPT = 600;

/** What the parser of the running server reads in each text of the corpus that passes the gate. */
export function readCorpus(seed: number): readonly (readonly [string, Parsed])[] {
  const statements = new Set<string>();
  for (const text of corpus(seed, TEXTS)) {
    const statement = passed(text);
    if (statement !== undefined) statements.add(statement);
  }
  const sent = [...statements];
  const told = runInside(
    readFileSync(join(import.meta.dir, "parser.mjs"), "utf8"),
    sent.map((statement) => `${JSON.stringify(statement)}\n`).join(""),
  );
  const parsed = told
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Parsed | null);
  if (parsed.length !== sent.length) throw new Error("the parser did not answer each statement");
  return sent.flatMap((statement, at) => {
    const read = parsed[at];
    return read === null || read === undefined ? [] : [[statement, read] as const];
  });
}

/** @throws Where the gate and the parser read one text otherwise. */
export function holdCorpus(seed: number): string {
  const read = readCorpus(seed);
  const other = read.filter(([statement, parsed]) => differences(statement, parsed).length > 0);
  if (other.length > 0)
    throw new Error(`${other.length} texts are read otherwise: ${JSON.stringify(other.slice(0, 3))}`);
  return `${read.length.toLocaleString("en-US")} texts that pass and are read, of ${TEXTS.toLocaleString("en-US")}`;
}

export function captureCorpus(version: string, seed: number): void {
  const read = readCorpus(seed);
  const every = Math.floor(read.length / KEPT);
  const kept = read.filter((_, at) => at % every === 0).slice(0, KEPT);
  write(`parsed-${version}.json`, `[\n${kept.map((each) => JSON.stringify(each)).join(",\n")}\n]\n`);
}
