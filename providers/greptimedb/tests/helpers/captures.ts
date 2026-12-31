/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { Handler } from "./fake-server";

export interface Captured {
  readonly sql: string;
  /** The user who asked, where it was not the one who may do everything. */
  readonly as?: "reader";
  readonly limit?: number;
  readonly status: number;
  readonly text: string;
}

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

const read = new Map<string, readonly Captured[]>();

export function captures(version: string): readonly Captured[] {
  let found = read.get(version);
  if (found === undefined) {
    const path = join(import.meta.dir, "..", "fixtures", `greptimedb-${version}`, "answers.json");
    found = JSON.parse(readFileSync(path, "utf8")) as Captured[];
    read.set(version, found);
  }
  return found;
}

export function captured(version: string, sql: string, as?: "reader"): Captured {
  const found = captures(version).find((each) => each.sql === sql && each.as === as);
  if (found === undefined) throw new Error(`no capture of ${sql}`);
  return found;
}

/** The answers by statement, for a fake server. */
export function capturedAnswers(version: string): Record<string, Handler> {
  const own = captures(version).filter(({ as }) => as === undefined);
  return Object.fromEntries(own.map(({ sql, status, text }) => [sql, { status, body: text }]));
}

/** A `Send` that answers as `version` was captured to, and fails with what the client makes of a refusal. */
export const replay =
  (version: string): Send =>
  async ({ sql }) => {
    const { status, text } = captured(version, sql);
    const body: unknown = JSON.parse(text);
    if (status !== 200) throw refusalOf({ status, body }, []);
    return { body, bytes: text.length };
  };
