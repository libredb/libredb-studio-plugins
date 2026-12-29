/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { HeadColumn } from "../../src/session";
import type { FakeAnswer } from "./fake-tdengine";

export interface Captured {
  readonly sql: string;
  readonly head: Readonly<Record<string, unknown>>;
  /** Each block's bytes in base64. */
  readonly blocks: readonly string[];
}

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

const read = new Map<string, readonly Captured[]>();

function capturesOf(version: string): readonly Captured[] {
  const path = join(import.meta.dir, "..", "fixtures", `tdengine-${version}`, "answers.json");
  const found = read.get(version) ?? (JSON.parse(readFileSync(path, "utf8")) as Captured[]);
  read.set(version, found);
  return found;
}

export function captured(version: string, sql: string): Captured {
  const found = capturesOf(version).find((each) => each.sql === sql);
  if (found === undefined) throw new Error(`no capture of ${sql}`);
  return found;
}

/** What the server said to each captured statement it refused. */
export function refusals(version: string): readonly { readonly code: number; readonly message: string }[] {
  return capturesOf(version)
    .map(({ head }) => head as { readonly code: number; readonly message: string })
    .filter(({ code }) => code !== 0);
}

/** The columns of an answer as the server names them, a time in the precision of the whole result. */
export function headOf({ head }: Captured): readonly HeadColumn[] {
  const { fields_names: names, fields_types: types, fields_precisions: precisions, fields_scales: scales } = head;
  return (names as string[]).map((name, at) => {
    const type = (types as number[])[at]!;
    return {
      name,
      type,
      precision: type === 9 ? (head.precision as number) : (precisions as number[])[at]!,
      scale: (scales as number[])[at]!,
    };
  });
}

/** The answer to `sql` as it was captured, or undefined where it was not. */
export function replayed(version: string, sql: string): FakeAnswer | undefined {
  const found = capturesOf(version).find((each) => each.sql === sql);
  if (found === undefined) return undefined;
  const { code, message, affected_rows: affected, is_update: isUpdate } = found.head;
  if (code !== 0) return { code: code as number, message: message as string };
  if (isUpdate === true) return { affected: affected as number };
  return {
    columns: headOf(found),
    precision: found.head.precision as number,
    blocks: found.blocks.map((block) => Buffer.from(block, "base64")),
  };
}
