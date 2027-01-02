/** The answers the live check captured of each server, as a fake server replays them: one that was not captured is none. */
import blaze from "../fixtures/blaze-1.14.1/answers.json" with { type: "json" };
import hapi401 from "../fixtures/hapi-fhir-9.0.0-r4.0.1/answers.json" with { type: "json" };
import hapi430 from "../fixtures/hapi-fhir-9.0.0-r4.3.0/answers.json" with { type: "json" };
import hapi500 from "../fixtures/hapi-fhir-9.0.0-r5.0.0/answers.json" with { type: "json" };
import medplum from "../fixtures/medplum-5.3.1/answers.json" with { type: "json" };
import { type Handler, outcome } from "./fake-server";

export interface Captured {
  /** The method, a space and the path with its query. */
  readonly target: string;
  /** The body it was asked with. */
  readonly request?: string;
  readonly status: number;
  readonly body: string;
}

const CAPTURES: Readonly<Record<string, readonly Captured[]>> = {
  "hapi-fhir-9.0.0-r4.0.1": hapi401,
  "hapi-fhir-9.0.0-r4.3.0": hapi430,
  "hapi-fhir-9.0.0-r5.0.0": hapi500,
  "blaze-1.14.1": blaze,
  "medplum-5.3.1": medplum,
};
export const SERVERS = Object.keys(CAPTURES);

/** What was captured of `server`. */
export const capturedOf = (server: string): readonly Captured[] => CAPTURES[server] ?? [];

/** A handler for each target that was asked of `server`. */
export function capturedAnswers(server: string): Record<string, Handler> {
  const captured = capturedOf(server);
  return Object.fromEntries(
    captured.map(({ target }): [string, Handler] => [
      target,
      ({ text }) =>
        captured.find((each) => each.target === target && (each.request ?? "") === text) ??
        outcome(500, `not captured: ${target} ${text}`),
    ]),
  );
}
