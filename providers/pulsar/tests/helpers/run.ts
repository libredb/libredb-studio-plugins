/** Runs of the editor's text on one connection to a fake server, as Studio's host asks for them. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { type Connected, connected } from "./client";
import type { FakeOptions } from "./pulsar-server";
import { type ReadResult, readResult } from "./served";

const WHOLE: PageBound = { unlimited: true };

export interface RunOptions {
  readonly page?: PageBound;
  readonly readOnly?: boolean;
  readonly runId?: string;
  /** The signal of the call. */
  readonly signal?: AbortSignal;
}

export interface Session extends Connected {
  readonly runs: ReturnType<typeof createRuns>;
  /** The answer of a run, whose result the caller reads. */
  execute(request: unknown, options?: RunOptions): Promise<Omit<ExecuteAnswer, "executionTimeMs">>;
  /** A run and all of its rows. */
  run(request: unknown, options?: RunOptions): Promise<ReadResult>;
}

export async function session(
  options: FakeOptions = {},
  connection?: Readonly<Record<string, string>>,
): Promise<Session> {
  const own = await connected(options, connection);
  const [runs, positions] = [createRuns(), createPositions()];
  const execute: Session["execute"] = async (
    request,
    { page = WHOLE, readOnly = false, runId, signal = new AbortController().signal } = {},
  ) => {
    const run = runs.start(runId);
    return runStatement({
      reader: own.reader(AbortSignal.any([signal, run.signal])),
      search: own.client.search,
      readOnly,
      positions,
      run,
      statement: typeof request === "string" ? request : JSON.stringify(request),
      page,
    });
  };
  return { ...own, runs, execute, run: async (request, more) => readResult(await execute(request, more)) };
}
