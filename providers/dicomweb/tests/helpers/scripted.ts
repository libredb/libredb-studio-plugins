/** A `Send` that answers a script, one answer for each request, and records what it was asked. */
import type { JsonObject } from "../../src/answer";
import type { Answer, Send } from "../../src/client";
import { DicomwebError } from "../../src/errors";
import type { DicomwebRequest } from "../../src/routes";

export interface Scripted {
  readonly send: Send;
  readonly asked: DicomwebRequest[];
  /** What each request asked for. */
  queries(): readonly (string | undefined)[];
}

type Script = readonly JsonObject[] | Partial<Answer> | Error | ((request: DicomwebRequest) => readonly JsonObject[]);

/** The rows are an answer by themselves, and an `Error` of the script is thrown in its turn. */
export function scripted(...answers: readonly Script[]): Scripted {
  const asked: DicomwebRequest[] = [];
  return {
    asked,
    queries: () => asked.map(({ query }) => query),
    async send(request) {
      const answer = answers[asked.length];
      asked.push(request);
      if (answer === undefined) throw new Error(`no answer is left for ${JSON.stringify(request)}`);
      if (answer instanceof Error) throw answer;
      const given = typeof answer === "function" ? answer(request) : answer;
      const rows = Array.isArray(given) ? given : [];
      return { rows, weight: rows.length * 1_000, said: undefined, ...(Array.isArray(given) ? {} : given) };
    },
  };
}

/** An archive that holds `rows` and answers the part of them a request asks for. */
export function archiveOf(rows: readonly JsonObject[], cap = Number.POSITIVE_INFINITY): Scripted {
  const from = ({ query = "" }: DicomwebRequest) => {
    const asked = new URLSearchParams(query);
    const offset = Number(asked.get("offset") ?? 0);
    return rows.slice(offset, offset + Math.min(Number(asked.get("limit") ?? cap), cap));
  };
  return scripted(...Array.from({ length: 1_000 }, () => from));
}

export const tooLarge = (): DicomwebError => new DicomwebError("byte-budget-refusal", "The answer is too large.");
export const refusedWith = (status: number): DicomwebError =>
  new DicomwebError(status === 401 ? "authentication" : "query", `refused with ${status}`, { status });
