/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { Answer, Send } from "../../src/client";
import type { Handler } from "./fake-server";

export interface Captured {
  readonly route: string;
  readonly sql?: string;
  readonly limit?: string;
  readonly status: number;
  readonly text: string;
}

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

export function captures(version: string): readonly Captured[] {
  const path = join(import.meta.dir, "..", "fixtures", `questdb-${version}`, "answers.json");
  return JSON.parse(readFileSync(path, "utf8")) as Captured[];
}

const nameOf = ({ route, sql }: Pick<Captured, "route" | "sql">): string =>
  sql === undefined ? route : `${route} ${sql}`;

/** The answers by the names a fake server looks for. */
export function capturedAnswers(version: string): Record<string, Handler> {
  return Object.fromEntries(
    captures(version).map((each) => [nameOf(each), { status: each.status, body: each.text }] as const),
  );
}

export function captured(version: string, sql: string, route = "exec"): Captured {
  const found = captures(version).find((each) => each.route === route && each.sql === sql);
  if (found === undefined) throw new Error(`no capture of ${route} ${sql}`);
  return found;
}

/** A `Send` that answers each statement from `rows`, columns and rows, and records what it was asked. */
export function scripted(
  answers: (sql: string) => { readonly columns: readonly string[]; readonly rows: readonly (readonly unknown[])[] },
) {
  const asked: string[] = [];
  const send: Send = async ({ sql = "" }): Promise<Answer> => {
    asked.push(sql);
    const { columns, rows } = answers(sql);
    return { body: { columns: columns.map((name) => ({ name, type: "STRING" })), dataset: rows }, bytes: 1 };
  };
  return { send, asked };
}
