/** That a statement nobody waits for any more is given up in a bounded time, on a client that answers in one moment. */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { AthenaRequest, JsonObject, RequestBounds } from "../../src/client";
import { AthenaError } from "../../src/errors";
import { runToEnd } from "../../src/statement";

afterEach(() => void setSystemTime());

function runOn(answer: (request: AthenaRequest, bounds: RequestBounds) => JsonObject) {
  const stop = new AbortController();
  const client = {
    send: async (request: AthenaRequest, bounds: RequestBounds) => ({ body: answer(request, bounds), bytes: 0 }),
    close: () => undefined,
  };
  return { stop, end: runToEnd({ client, start: {}, secretForms: [], stop: stop.signal, named: () => stop.abort() }) };
}

test("a statement that goes on after its stop is given up after fifteen seconds", async () => {
  const began = Date.now();
  setSystemTime(new Date(began));
  let seconds = 0;
  const left: number[] = [];
  const { end } = runOn(({ operation }, { deadline }) => {
    if (operation === "StartQueryExecution") return { QueryExecutionId: "an-id" };
    left.push(deadline - began);
    if (operation === "StopQueryExecution") return {};
    seconds += 5;
    if (seconds > 60) throw new Error("the statement is asked after without an end");
    setSystemTime(new Date(began + seconds * 1_000));
    return { QueryExecution: { Status: { State: "RUNNING" } } };
  });
  expect(await end).toEqual({ kind: "unconfirmed", id: "an-id", refused: false });
  expect(seconds).toBe(15);
  expect(Math.max(...left)).toBe(15_000);
});

test("a start that gets no answer is given up after two attempts of thirty seconds each", async () => {
  const given: number[] = [];
  const { end } = runOn((_request, { deadline }) => {
    given.push(deadline - Date.now());
    throw new AthenaError("timeout", "no answer", { unsettled: true, passing: true });
  });
  await expect(end).rejects.toMatchObject({ kind: "connection" });
  expect(given).toHaveLength(2);
  for (const ms of given) expect(ms).toBeWithin(29_000, 30_001);
});
