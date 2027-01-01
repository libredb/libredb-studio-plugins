/**
 * The answers and refusals the live check captured of the tested versions, as a fake server replays them. A request is
 * answered only where the same one was captured, so a test sees what the package really asks for.
 */
import answers29 from "../fixtures/typesense-29.1/answers.json" with { type: "json" };
import refusals29 from "../fixtures/typesense-29.1/refusals.json" with { type: "json" };
import answers30 from "../fixtures/typesense-30.2/answers.json" with { type: "json" };
import refusals30 from "../fixtures/typesense-30.2/refusals.json" with { type: "json" };
import type { Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import { type TypesenseRequest, routeOf, targetOf } from "../../src/routes";
import { type Answer, errorAnswer, type Handler } from "./fake-server";
import { answerOf } from "./scripted";

export interface Captured {
  /** The method, a space and the path with its query. */
  readonly target: string;
  /** The body it was asked with. */
  readonly request?: string;
  readonly status: number;
  readonly body: string;
}

const CAPTURES = {
  "29.1": { answers: answers29 as readonly Captured[], refusals: refusals29 },
  "30.2": { answers: answers30 as readonly Captured[], refusals: refusals30 },
};
export type Version = keyof typeof CAPTURES;
export const VERSIONS = Object.keys(CAPTURES) as readonly Version[];

export type Refused = keyof typeof refusals30;
export const capturedRefusal = (version: Version, what: Refused): Captured => CAPTURES[version].refusals[what];

const targetFor = (request: TypesenseRequest): string => {
  const { path, params } = targetOf(request);
  return `${routeOf(request.route).method} ${path}${params.size === 0 ? "" : `?${params}`}`;
};

/** The captured answer to a request, which has to be one of those that were asked. */
function found(version: Version, target: string, text: string): Captured {
  const answer = CAPTURES[version].answers.find((each) => each.target === target && (each.request ?? "") === text);
  if (answer === undefined) throw new Error(`not captured: ${target} ${text}`);
  return answer;
}

/** A `Send` that answers what the version was captured to answer, but for `refuse`, which gets a 401. */
export function capturedSend(
  version: Version,
  refuse: (request: TypesenseRequest) => boolean = () => false,
): { readonly send: Send; readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async send(request) {
      const target = targetFor(request);
      asked.push(target);
      if (refuse(request)) {
        const { status, body } = capturedRefusal(version, "a key without the action");
        throw refusalOf(status, JSON.parse(body).message, { request, secretForms: [] });
      }
      const { status, body } = found(version, target, request.body ?? "");
      if (status !== 200) throw refusalOf(status, JSON.parse(body).message, { request, secretForms: [] });
      return answerOf(body);
    },
  };
}

/** A handler for each captured target. */
export function capturedAnswers(version: Version): Record<string, Handler> {
  return Object.fromEntries(
    CAPTURES[version].answers.map(({ target }): [string, Handler] => [
      target,
      ({ text }): Answer => {
        const same = CAPTURES[version].answers.find((each) => each.target === target && (each.request ?? "") === text);
        return same === undefined
          ? errorAnswer(400, `not captured: ${target} ${text}`)
          : { status: same.status, body: same.body };
      },
    ]),
  );
}
