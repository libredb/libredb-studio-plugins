/**
 * The answers and refusals the live check captured of the tested versions, as a fake server replays them. A request is
 * answered only where the same one was captured, so a test sees what the package really asks for.
 */
import cloud10 from "../fixtures/solr-10.1.0/cloud-answers.json" with { type: "json" };
import cloudRefusals10 from "../fixtures/solr-10.1.0/cloud-refusals.json" with { type: "json" };
import standalone10 from "../fixtures/solr-10.1.0/standalone-answers.json" with { type: "json" };
import standaloneRefusals10 from "../fixtures/solr-10.1.0/standalone-refusals.json" with { type: "json" };
import cloud9 from "../fixtures/solr-9.11.0/cloud-answers.json" with { type: "json" };
import cloudRefusals9 from "../fixtures/solr-9.11.0/cloud-refusals.json" with { type: "json" };
import standalone9 from "../fixtures/solr-9.11.0/standalone-answers.json" with { type: "json" };
import standaloneRefusals9 from "../fixtures/solr-9.11.0/standalone-refusals.json" with { type: "json" };
import { type Answer, errorAnswer, type Handler } from "./fake-server";

export interface Captured {
  readonly route: string;
  readonly name?: string;
  /** The body it was asked with. */
  readonly request?: string;
  readonly status: number;
  readonly type: string;
  readonly body: string;
}

interface Capture {
  readonly answers: readonly Captured[];
  readonly refusals: Readonly<Record<string, Captured>>;
}

export const CAPTURES = {
  "10.1.0 cloud": { answers: cloud10, refusals: cloudRefusals10 },
  "10.1.0 standalone": { answers: standalone10, refusals: standaloneRefusals10 },
  "9.11.0 cloud": { answers: cloud9, refusals: cloudRefusals9 },
  "9.11.0 standalone": { answers: standalone9, refusals: standaloneRefusals9 },
} satisfies Record<string, Capture>;

export type ServerName = keyof typeof CAPTURES;
export const SERVERS = Object.keys(CAPTURES) as readonly ServerName[];

const replayed = ({ status, type, body }: Captured): Answer => ({
  status,
  headers: { "content-type": type },
  body,
});

/** A handler for each captured route. */
export function capturedAnswers(server: ServerName): Record<string, Handler> {
  const answers: readonly Captured[] = CAPTURES[server].answers;
  return Object.fromEntries(
    answers.map(({ route }): [string, Handler] => [
      route,
      ({ name, text }) => {
        const found = answers.find(
          (each) => each.route === route && each.name === name && (each.request ?? "") === text,
        );
        return found === undefined ? errorAnswer(400, `not captured: ${name} ${text}`) : replayed(found);
      },
    ]),
  );
}
