/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { WireResponse } from "../../src/frames";
import { type Received, Status, type Step } from "./fake-server";

/** One text with where it ran and who sent it, and the frames or the status it was answered. */
export interface Captured {
  readonly as: string;
  readonly text: string;
  readonly namespace?: string;
  readonly database?: string;
  readonly frames: readonly WireResponse[];
  readonly status?: { readonly code: number; readonly details: string };
}

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

const read = (version: string, name: string): readonly Captured[] =>
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "fixtures", `surrealdb-${version}`, `${name}.json`), "utf8"),
  ) as Captured[];

/** What the package asks for the tree, the sources, the panels and the checks, by each kind of user. */
export const treeCaptures = (version: string) => read(version, "tree");
/** One text for each value, each shape of an answer and each way to fail. */
export const answerCaptures = (version: string) => read(version, "answers");

export const stepsOf = ({ frames, status }: Captured): readonly Step[] => [
  ...frames,
  ...(status === undefined ? [] : [new Status(status.code, status.details)]),
];

/** Answers each text as it was captured for this user and place; a text nobody captured fails the test. */
export function replay(captures: readonly Captured[], as: string) {
  return ({ text, metadata }: Received): readonly Step[] => {
    const found = captures.find(
      (each) =>
        each.as === as &&
        each.text === text &&
        each.namespace === metadata["surreal-ns"] &&
        each.database === metadata["surreal-db"],
    );
    if (found === undefined) return [new Status(2, `no capture of ${text} by ${as}`)];
    return stepsOf(found);
  };
}
