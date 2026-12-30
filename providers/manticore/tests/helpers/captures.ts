/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { readAnswer } from "../../src/answer";
import type { Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { Handler } from "./fake-server";

export interface Captured {
  readonly sql: string;
  readonly status: number;
  readonly text: string;
}

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

export function captures(version: string): readonly Captured[] {
  const path = join(import.meta.dir, "..", "fixtures", `manticore-${version}.json`);
  return JSON.parse(readFileSync(path, "utf8")) as Captured[];
}

/** The one captured answer whose statement holds `part`. */
export function captured(version: string, part: string): Captured {
  const found = captures(version).filter(({ sql }) => sql.includes(part));
  if (found.length !== 1) throw new Error(`${found.length} captures hold ${part}`);
  return found[0] as Captured;
}

/** The answers by their statements, as a fake server takes them. */
export const capturedAnswers = (version: string): Record<string, Handler> =>
  Object.fromEntries(captures(version).map(({ sql, status, text }) => [sql, { status, body: text }] as const));

/** A `Send` that reads each statement's answer from `answers`, and records what it was asked. */
export function scripted(answers: (sql: string) => { readonly status?: number; readonly body?: string } | undefined) {
  const asked: string[] = [];
  const send: Send = async (sql) => {
    asked.push(sql);
    const { status = 200, body = "" } = answers(sql) ?? {};
    const answer = readAnswer(body);
    if ("error" in answer) throw refusalOf({ status, error: answer.error }, []);
    return { sets: answer.sets, bytes: Buffer.byteLength(body) };
  };
  return { send, asked };
}

/** `scripted` over what one version answered. */
export function replay(version: string) {
  const answers = capturedAnswers(version);
  return scripted((sql) => {
    const found = answers[sql];
    if (found === undefined || typeof found === "function") throw new Error(`no capture of ${sql}`);
    return found;
  });
}
