/** A `Send` that answers a script, one answer for each request, and records what it was asked. */
import type { Send } from "../../src/client";
import { FhirError } from "../../src/errors";
import type { FhirRequest } from "../../src/routes";
import { answerOf } from "./descriptions";

export interface Scripted {
  readonly send: Send;
  readonly asked: FhirRequest[];
  /** What each request asked for, as its form or its place. */
  forms(): readonly (string | undefined)[];
}

/** An `Error` of the script is thrown in its turn. */
export function scripted(...answers: readonly unknown[]): Scripted {
  const asked: FhirRequest[] = [];
  return {
    asked,
    forms: () => asked.map(({ form, rest, query }) => form ?? `${rest}?${query}`),
    async send(request) {
      const answer = answers[asked.length];
      asked.push(request);
      if (answer === undefined) throw new Error(`no answer is left for ${JSON.stringify(request)}`);
      if (answer instanceof Error) throw answer;
      return answerOf(answer);
    },
  };
}

export const tooLarge = (): FhirError => new FhirError("byte-budget-refusal", "The answer is too large.");
export const refusedWith = (status: number, said?: string): FhirError =>
  new FhirError(status === 401 ? "authentication" : "query", `refused with ${status}`, { status, said });
