/**
 * The answers and refusals the live check captured of the two servers the package is tested on, as a fake server
 * replays them. A request is answered only where the same one was captured, so a test sees what the package really
 * asks for.
 */
import localAnswers from "../fixtures/dynamodb-local-3.3.2/answers.json" with { type: "json" };
import localRefusals from "../fixtures/dynamodb-local-3.3.2/refusals.json" with { type: "json" };
import scyllaAnswers from "../fixtures/scylla-2026.4.2/answers.json" with { type: "json" };
import scyllaRefusals from "../fixtures/scylla-2026.4.2/refusals.json" with { type: "json" };
import { errorAnswer, type Handler } from "./fake-server";

export type ServerName = "local" | "scylla";

interface Captured {
  readonly operation: string;
  readonly request: object;
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

const ANSWERS: Readonly<Record<ServerName, readonly Captured[]>> = {
  local: localAnswers as readonly Captured[],
  scylla: scyllaAnswers as readonly Captured[],
};
export const REFUSALS: Readonly<Record<ServerName, Readonly<Record<string, Captured>>>> = {
  local: localRefusals as Readonly<Record<string, Captured>>,
  scylla: scyllaRefusals as Readonly<Record<string, Captured>>,
};

/** The body of the captured answer to `request`. */
export function capturedBody(server: ServerName, operation: string, request: object): Captured["body"] {
  const found = ANSWERS[server].find((each) => each.operation === operation && Bun.deepEquals(each.request, request));
  if (found === undefined) throw new Error(`no captured ${operation} of ${JSON.stringify(request)}`);
  return found.body;
}

/** A handler for each captured operation. */
export function capturedAnswers(server: ServerName): Record<string, Handler> {
  const operations = new Set(ANSWERS[server].map(({ operation }) => operation));
  return Object.fromEntries(
    [...operations].map((operation): [string, Handler] => [
      operation,
      ({ body }) => {
        const found = ANSWERS[server].find(
          (each) => each.operation === operation && Bun.deepEquals(each.request, body),
        );
        return found ?? errorAnswer("ValidationException", `not captured: ${JSON.stringify(body)}`);
      },
    ]),
  );
}
