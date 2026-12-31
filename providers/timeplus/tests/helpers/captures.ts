/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { Send } from "../../src/client";
import { ANSWERS, type Captured } from "../live/captures";
import type { Handler } from "./fake-server";

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);
export const NEWEST = VERSIONS.at(-1) as string;

const read = new Map<string, readonly Captured[]>();

export function captures(version: string): readonly Captured[] {
  const path = join(import.meta.dir, "..", "fixtures", `proton-${version}`, "answers.json");
  const known = read.get(version) ?? (JSON.parse(readFileSync(path, "utf8")) as Captured[]);
  read.set(version, known);
  return known;
}

/** The answers by the statements a fake server looks for. */
export function capturedAnswers(version: string, { bare = false } = {}): Record<string, Handler> {
  return Object.fromEntries(
    captures(version)
      .filter((each) => (each.bare === true) === bare)
      .map(({ sql, status, format, text }) => [sql, { status, format, text }] as const),
  );
}

/** The answer to one of the statements the live script names, or to the statement `name` itself. */
export function captured(version: string, name: string, { bare = false } = {}): Captured {
  const sql = ANSWERS[name] ?? name;
  const found = captures(version).find((each) => each.sql === sql && (each.bare === true) === bare);
  if (found === undefined) throw new Error(`no capture of ${sql}`);
  return found;
}

/** A `Send` that answers each statement from `answers`, columns and rows, and records what it was asked. */
export function scripted(
  answers: (sql: string) => { readonly columns: readonly string[]; readonly rows: readonly (readonly unknown[])[] },
) {
  const asked: string[] = [];
  const send: Send = async ({ sql }) => {
    asked.push(sql);
    const { columns, rows } = answers(sql);
    // A statement may ask for fewer columns than a test hands out.
    const wide = rows.map((row) => columns.map((_, at) => row[at] ?? null));
    return { body: { meta: columns.map((name) => ({ name, type: "string" })), data: wide }, bytes: 1 };
  };
  return { send, asked };
}
