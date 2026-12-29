/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { Dialect } from "../../src/connection-options";
import type { FakeAnswer } from "./fake-iotdb";
import { type ReadFields, readMessage } from "./wire";

export interface Captured {
  readonly dialect: Dialect;
  readonly sql: string;
  /** The body of each reply in base64, that to the statement first. */
  readonly replies: readonly string[];
  /** What of the replies is readable text. */
  readonly texts: readonly string[];
}

/** The versions of each model. */
export const VERSIONS: Readonly<Record<Dialect, readonly string[]>> = {
  tree: manifest.compatibility[0]!.tested.map(({ version }) => version),
  table: manifest.compatibility[1]!.tested.map(({ version }) => version),
};

const read = new Map<string, readonly Captured[]>();

function capturesOf(version: string, dialect: Dialect): readonly Captured[] {
  const path = join(import.meta.dir, "..", "fixtures", `iotdb-${version}`, "answers.json");
  const found = read.get(version) ?? (JSON.parse(readFileSync(path, "utf8")) as Captured[]);
  read.set(version, found);
  return found.filter((each) => each.dialect === dialect);
}

const bodiesOf = ({ replies }: Captured): readonly Buffer[] => replies.map((reply) => Buffer.from(reply, "base64"));

/** What the server said to each captured statement it refused. */
export function refusals(
  version: string,
  dialect: Dialect,
): readonly { readonly sql: string; readonly code: number; readonly message: string }[] {
  return capturesOf(version, dialect).flatMap((each) => {
    const { 1: status } = readMessage(bodiesOf(each)[0]!).args[0] as ReadFields;
    const { 1: code, 2: message } = status as ReadFields;
    return code === 200 ? [] : [{ sql: each.sql, code: code as number, message: String(message ?? "") }];
  });
}

/** The answer of a server that replays the captures, or undefined for a statement that was not captured. */
export function replayed(version: string, dialect: Dialect, sql: string): FakeAnswer | undefined {
  const found = capturesOf(version, dialect).find((each) => each.sql === sql);
  return found === undefined ? undefined : { replies: bodiesOf(found) };
}
