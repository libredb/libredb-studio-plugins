/** The answers the live check captured of each version, as a fake server replays them. */
import earlier from "../fixtures/dgraph-24.1.9.json" with { type: "json" };
import later from "../fixtures/dgraph-25.5.2.json" with { type: "json" };
import { type Handler, QUERIES, textOf } from "./fake-server";

export interface Captured {
  /** The method, a space and the path with its query. */
  readonly target: string;
  /** The text of the query that was sent. */
  readonly query?: string;
  readonly status: number;
  readonly body: string;
}

const CAPTURES: Readonly<Record<string, readonly Captured[]>> = { "24.1.9": earlier, "25.5.2": later };
export const VERSIONS = Object.keys(CAPTURES);

/** What was captured of `version`. */
export const capturedOf = (version: string): readonly Captured[] => CAPTURES[version] ?? [];

/** A handler for each target that was asked of `version`; a query that was not captured is none. */
export function capturedAnswers(version: string): Record<string, Handler> {
  const captured = capturedOf(version);
  const others = captured.filter(({ query }) => query === undefined);
  return {
    ...Object.fromEntries(others.map(({ target, status, body }) => [target, { status, body }])),
    [QUERIES]: (request) => {
      const found = captured.find(({ query }) => query === textOf(request));
      if (found === undefined) throw new Error(`not captured: ${textOf(request)}`);
      return { status: found.status, body: found.body };
    },
  };
}
