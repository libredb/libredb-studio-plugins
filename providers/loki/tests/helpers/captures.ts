/**
 * The answers and refusals the live check captured of the tested versions, as a fake server replays them. A request is
 * answered only where the same one was captured, so a test sees what the package really asks for. Its times are left
 * out of that: they are the run's.
 */
import answers30 from "../fixtures/loki-3.0.0/answers.json" with { type: "json" };
import refusals30 from "../fixtures/loki-3.0.0/refusals.json" with { type: "json" };
import answers37 from "../fixtures/loki-3.7.11/answers.json" with { type: "json" };
import refusals37 from "../fixtures/loki-3.7.11/refusals.json" with { type: "json" };
import type { RouteName } from "../../src/routes";
import { errorAnswer, type Handler } from "./fake-server";

export interface Captured {
  readonly route: RouteName;
  readonly label?: string;
  readonly params: Readonly<Record<string, string>>;
  readonly status: number;
  readonly type: string;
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
  "3.0.0": captureOf(answers30, refusals30),
  "3.7.11": captureOf(answers37, refusals37),
} as const;

export type Version = keyof typeof CAPTURES;
export const VERSIONS = Object.keys(CAPTURES) as readonly Version[];

/** What tells one request from another beside its times; the first line of a query is the package's own. */
function asked({ route, label, params }: Pick<Captured, "params"> & { route: string; label?: string | undefined }) {
  const query = (params.query ?? params["match[]"])?.replace(/^#[^\n]*\n/, "");
  return JSON.stringify([route, label, query, params.limit, params.direction]);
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
        return { status: found.status, headers: { "content-type": found.type }, body: found.body };
      },
    ]),
  );
}
