/** What each version was captured to answer (tests/live/captures.ts), for a server that replays it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { type Answer, errorAnswer, type Handler } from "./fake-server";
import { answerOf } from "./scripted";

interface Captured {
  readonly target: string;
  readonly body?: string;
  readonly status: number;
  readonly text: string;
}

export const VERSIONS: readonly string[] = manifest.compatibility[0]!.tested.map(({ version }) => version);

function read<T>(version: string, file: string): T {
  const path = join(import.meta.dir, "..", "fixtures", `chromadb-${version}`, `${file}.json`);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

const replayed = ({ status, text }: Captured): Answer => ({ status, body: text });

/** The answers by target, each request answered by its body. */
export function capturedAnswers(version: string): Record<string, Handler> {
  const answers = Map.groupBy(read<Captured[]>(version, "answers"), ({ target }) => target);
  return Object.fromEntries(
    [...answers].map(([target, all]) => [
      target,
      ({ text }: { readonly text: string }): Answer => {
        const found = all.find(({ body = "" }) => body === text);
        return found === undefined ? errorAnswer(400, "NotCaptured", `not captured: ${text}`) : replayed(found);
      },
    ]),
  );
}

/** The answer to `target` with `body`, as the client hands it on. */
export function captured(version: string, target: string, body?: string) {
  const found = read<Captured[]>(version, "answers").find((each) => each.target === target && each.body === body);
  if (found === undefined) throw new Error(`no capture of ${target} with ${body}`);
  return answerOf(found.text, found.status);
}

/** A refusal by what was wrong with the request. */
export function capturedRefusal(version: string, what: string): { readonly target: string; readonly answer: Answer } {
  const found = read<Record<string, Captured>>(version, "refusals")[what];
  if (found === undefined) throw new Error(`no capture of ${what}`);
  return { target: found.target, answer: replayed(found) };
}
