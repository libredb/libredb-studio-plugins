/** The answers the live check captured of each archive, as a fake server replays them: one that was not captured is none. */
import dcm4chee from "../fixtures/dcm4chee-arc-5.36.0/answers.json" with { type: "json" };
import dcm4cheeOthers from "../fixtures/dcm4chee-arc-5.36.0/others.json" with { type: "json" };
import orthanc from "../fixtures/orthanc-1.13.1/answers.json" with { type: "json" };
import orthancOthers from "../fixtures/orthanc-1.13.1/others.json" with { type: "json" };
import { type Handler, refusing } from "./fake-server";

export interface Captured {
  /** The method, a space and the path with its query. */
  readonly target: string;
  readonly status: number;
  readonly body: string;
}

const CAPTURES: Readonly<Record<string, readonly Captured[]>> = {
  "orthanc-1.13.1": orthanc,
  "dcm4chee-arc-5.36.0": dcm4chee,
};
/** What was captured of each where it refuses a request, and where another interface of it answers. */
export const OTHERS: readonly Captured[] = [...orthancOthers, ...dcm4cheeOthers];
export const ARCHIVES = Object.keys(CAPTURES);

/** What was captured of `archive`. */
export const capturedOf = (archive: string): readonly Captured[] => CAPTURES[archive] ?? [];

/** A handler for each target that was asked of `archive`. */
export function capturedAnswers(archive: string): Record<string, Handler> {
  const answers = capturedOf(archive).map(({ target, status, body }): [string, Handler] => [target, { status, body }]);
  return { ...Object.fromEntries(answers), "*": ({ target }) => refusing(500, `not captured: ${target}`) };
}
