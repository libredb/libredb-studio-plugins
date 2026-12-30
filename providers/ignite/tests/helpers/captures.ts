/** What each engine of each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Reader } from "../../src/codec";
import { type Read, readerOf } from "../../src/reads";
import { refusalOf } from "../../src/refusals";
import { type FakeAnswer, NODE } from "./fake-ignite";

export type Captured =
  /** The bytes of the answer and of each part behind it, in base64. */
  | { readonly sql: string; readonly body: string; readonly parts?: readonly string[] }
  | { readonly sql: string; readonly status: number; readonly message: string };

export interface CapturedTime {
  readonly zone: string;
  readonly times: readonly {
    readonly form: "DATE" | "TIME" | "TIMESTAMP";
    readonly ms: number;
    readonly nanos: number;
    readonly words: string;
  }[];
}

/** The servers that were captured: a version and the engine that reads its statements. */
export const SERVERS = ["2.16.0-h2", "2.16.0-calcite", "2.18.0-h2", "2.18.0-calcite"] as const;
export type CapturedServer = (typeof SERVERS)[number];

const readJson = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", `${name}.json`), "utf8"));

interface Fixture {
  readonly node: string;
  readonly answers: readonly Captured[];
}
const fixtures = new Map<string, Fixture>();

function fixtureOf(server: CapturedServer): Fixture {
  const found = fixtures.get(server) ?? (readJson(server) as Fixture);
  fixtures.set(server, found);
  return found;
}

export const capturedTimes = (): readonly CapturedTime[] => readJson("times") as CapturedTime[];

/** What a server said to each captured statement it refused. */
export function refusals(server: CapturedServer): readonly Extract<Captured, { status: number }>[] {
  return fixtureOf(server).answers.filter((each) => "status" in each);
}

/** The answer to `sql` as it was captured, or undefined where it was not; the node is the one of the stand-in. */
export function replayed(server: CapturedServer, sql: string): FakeAnswer | undefined {
  const { node, answers } = fixtureOf(server);
  const found = answers.find((each) => each.sql === sql.replaceAll(NODE, node));
  if (found === undefined) return undefined;
  if ("status" in found) return { status: found.status, message: found.message };
  const parts = (found.parts ?? []).map((bytes) => Buffer.from(bytes, "base64"));
  return { body: Buffer.from(found.body, "base64"), parts };
}

/** The package's own statements over what a server answered, without a socket between. */
export function capturedRead(server: CapturedServer): Read {
  let left: Buffer[] = [];
  return readerOf({
    node: NODE,
    async statement(sql) {
      const answer = replayed(server, sql);
      if (answer === undefined) throw new Error(`no capture of ${sql}`);
      if (typeof answer === "object" && "status" in answer) {
        throw refusalOf(answer, { sql, schema: undefined, secretForms: [] });
      }
      if (typeof answer !== "object" || !("body" in answer)) throw new Error("not a captured answer");
      left = [...(answer.parts ?? [])];
      const part = new Reader(answer.body);
      const cursor = part.i64();
      const columns = Array.from({ length: part.i32() }, () => part.words());
      return { cursor, columns, part };
    },
    next: async () => new Reader(left.shift()!),
    end() {},
  });
}
