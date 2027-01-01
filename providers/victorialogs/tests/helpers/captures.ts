/**
 * The answers and refusals the live check captured of the tested versions, as a fake server replays them. A request is
 * answered only where the same one was captured, so a test sees what the package really asks for. Its times are left
 * out of that: they are the run's.
 */
import answers40 from "../fixtures/victorialogs-1.40.0/answers.json" with { type: "json" };
import refusals40 from "../fixtures/victorialogs-1.40.0/refusals.json" with { type: "json" };
import answers57 from "../fixtures/victorialogs-1.57.0/answers.json" with { type: "json" };
import refusals57 from "../fixtures/victorialogs-1.57.0/refusals.json" with { type: "json" };
import type { RouteName } from "../../src/routes";
import { errorAnswer, type Handler } from "./fake-server";

export interface Captured {
  readonly route: RouteName;
  readonly params: Readonly<Record<string, string>>;
  readonly status: number;
  readonly type: string;
  readonly partial?: string;
  readonly body: string;
}

interface Capture {
  /** The moment the lines count back from, in nanoseconds. */
  readonly now: string;
  readonly answers: Readonly<Record<string, Captured>>;
  readonly refusals: Readonly<Record<string, Captured>>;
}

function captureOf({ now, ...answers }: object & { now: string }, { now: _, ...refusals }: object & { now: string }) {
  return { now, answers, refusals } as unknown as Capture;
}

export const CAPTURES = {
  "1.40.0": captureOf(answers40, refusals40),
  "1.57.0": captureOf(answers57, refusals57),
} as const;

export type Version = keyof typeof CAPTURES;
export const VERSIONS = Object.keys(CAPTURES) as readonly Version[];

/** What tells one request from another beside its times; the first line of a query is the editor's own. */
function asked({ route, params }: Pick<Captured, "params"> & { route: string }) {
  return JSON.stringify([route, params.query?.replace(/^#[^\n]*\n/, ""), params.field, params.limit, params.step]);
}

/** A handler for each captured route. */
export function capturedAnswers(version: Version): Record<string, Handler> {
  const all = Object.entries(CAPTURES[version].answers).filter(([what]) => !what.startsWith("a tenant"));
  return Object.fromEntries(
    all.map(([, { route }]): [string, Handler] => [
      route,
      (request) => {
        const found = all.find(([, each]) => asked(each) === asked(request))?.[1];
        if (found === undefined) return errorAnswer(400, `not captured: ${asked(request)}`);
        const headers = {
          "content-type": found.type,
          ...(found.partial === undefined ? {} : { "vl-partial-response": found.partial }),
        };
        return { status: found.status, headers, body: found.body };
      },
    ]),
  );
}
