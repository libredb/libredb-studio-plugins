/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { Answer, Send } from "../../src/client";
import type { Answer as ServerAnswer, Handler, Recorded } from "./fake-server";
import { table } from "./fake-server";

export interface Captured {
  readonly as: string;
  readonly sql: string;
  readonly args?: readonly unknown[];
  readonly status: number;
  readonly text: string;
}

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

function captures(version: string): readonly Captured[] {
  const path = join(import.meta.dir, "..", "fixtures", `cratedb-${version}.json`);
  return JSON.parse(readFileSync(path, "utf8")) as Captured[];
}

export function captured(version: string, sql: string, as = "owner"): Captured {
  const found = captures(version).find((each) => each.sql === sql && each.as === as);
  if (found === undefined) throw new Error(`no capture of ${sql} as ${as}`);
  return found;
}

/** Answers every statement as `version` answered it to `as`, by its text and its arguments. */
export function replay(version: string, as = "owner"): Record<string, Handler> {
  const all = captures(version).filter((each) => each.as === as);
  const keyOf = (sql: string, args: unknown): string => JSON.stringify([sql, args]);
  const byKey = new Map(all.map((each) => [keyOf(each.sql, each.args), each] as const));
  const handler = ({ sql, args }: Recorded): ServerAnswer => {
    const found = byKey.get(keyOf(sql, args));
    if (found === undefined) throw new Error(`no capture of ${sql} with ${JSON.stringify(args)}`);
    const isJson = found.text.startsWith("{");
    return { status: found.status, body: found.text, headers: isJson ? {} : { "content-type": "text/plain" } };
  };
  return Object.fromEntries(["*", ...all.map(({ sql }) => sql)].map((sql) => [sql, handler] as const));
}

/** A `Send` that answers each statement from the columns and rows `answers` has for it, and records what it was asked. */
export function scripted(
  answers: (
    sql: string,
    args: readonly unknown[] | undefined,
  ) => readonly [columns: readonly string[], rows: readonly (readonly unknown[])[]],
) {
  const asked: (readonly [sql: string, args: readonly unknown[] | undefined])[] = [];
  const send: Send = async ({ sql, args }): Promise<Answer> => {
    asked.push([sql, args]);
    return { body: table(...answers(sql, args)).body, bytes: 1 };
  };
  return { send, asked };
}
