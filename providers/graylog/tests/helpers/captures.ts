/**
 * The answers and refusals the live check captured of the tested versions, as a fake server replays them. A request is
 * answered only where the same one was captured, so a test sees what the package really asks for. Its times are left
 * out of that and are written into the answer, as the server states the range it read.
 */
import answers60 from "../fixtures/graylog-6.0.14/answers.json" with { type: "json" };
import refusals60 from "../fixtures/graylog-6.0.14/refusals.json" with { type: "json" };
import answers72 from "../fixtures/graylog-7.2.3/answers.json" with { type: "json" };
import refusals72 from "../fixtures/graylog-7.2.3/refusals.json" with { type: "json" };
import { GRAYLOG_ROUTES } from "../../src/routes";
import { errorAnswer, type Handler } from "./fake-server";

/** One request the package sent and what the server answered. */
export interface Exchange {
  readonly path: string;
  readonly body?: unknown;
  readonly status: number;
  readonly type: string | null;
  readonly text: string;
}

interface Capture {
  /** The moment the messages count back from, in milliseconds. */
  readonly now: number;
  readonly answers: Readonly<Record<string, readonly Exchange[]>>;
  readonly refusals: Readonly<Record<string, Exchange>>;
}

function captureOf({ now, ...answers }: { now: number }, { now: _, ...refusals }: { now: number }): Capture {
  return { now, answers, refusals } as unknown as Capture;
}

export const CAPTURES = {
  "6.0.14": captureOf(answers60, refusals60),
  "7.2.3": captureOf(answers72, refusals72),
} as const;

export type Version = keyof typeof CAPTURES;
export const VERSIONS = Object.keys(CAPTURES) as readonly Version[];

interface Timed {
  readonly queries?: readonly { readonly timerange: object }[];
}

/** What tells one body from another beside its times. */
const asked = (body: unknown): string =>
  JSON.stringify(body, (name, value: unknown) => (name === "timerange" ? undefined : value)) ?? "";

/**
 * The captured text with the range that was asked for now in the place of the captured one. The rest stays as it was
 * sent, since reading it would round its largest numbers.
 */
function over(text: string, body: unknown): string {
  const range = (body as Timed | undefined)?.queries?.[0]?.timerange;
  if (range === undefined) return text;
  return text.replace(/"effective_timerange":\{[^{}]*\}/g, () => `"effective_timerange":${JSON.stringify(range)}`);
}

/** A handler for each route. */
export function capturedAnswers(version: Version): Record<string, Handler> {
  const all = Object.values(CAPTURES[version].answers).flat();
  return Object.fromEntries(
    Object.entries(GRAYLOG_ROUTES).map(([route, { path }]): [string, Handler] => [
      route,
      ({ body }) => {
        const found = all.find((each) => each.path === `/api/${path}` && asked(each.body) === asked(body));
        if (found === undefined) return errorAnswer(400, `not captured: ${route} ${asked(body)}`);
        return {
          status: found.status,
          ...(found.type === null ? {} : { headers: { "content-type": found.type } }),
          body: over(found.text, body),
        };
      },
    ]),
  );
}
