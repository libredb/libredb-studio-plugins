/** One run of the editor: a read request, one call, rows. */
import type { CallContext, ExecuteAnswer, ExecuteRequest } from "@libredb/provider-sdk/calls";
import { rowsSource } from "@libredb/provider-sdk/calls";
import { READ_MS } from "./constants";
import { RequestRefusal } from "./errors";
import { parseReadRequest } from "./read-request";
import { rowsOf } from "./rows";
import { type GnmiSession, readFailure, stepTime } from "./session";

/** `run` with a signal that `console.cancel` can abort by the run's id, for as long as it runs. */
async function cancellable<T>(
  session: GnmiSession,
  runId: string | undefined,
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (runId === undefined) return run(signal);
  if (session.runs.has(runId)) {
    throw new RequestRefusal("run-in-progress", "A read with this run id is still running. Nothing was sent.");
  }
  const stop = new AbortController();
  session.runs.set(runId, stop);
  try {
    return await run(AbortSignal.any([signal, stop.signal]));
  } finally {
    session.runs.delete(runId);
  }
}

export async function execute(session: GnmiSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const read = parseReadRequest(request.statement);
  const started = Date.now();
  return cancellable(session, request.runId, ctx.signal, async (signal) => {
    const time = stepTime({ deadline: ctx.deadline, signal }, READ_MS);
    const { client, encoding, options } = session;
    const asked = { paths: read.paths, origin: read.origin ?? options.pathOrigin, encoding };
    try {
      const answer =
        read.way === "once"
          ? await client.once(asked, time)
          : await client.get(
              { ...asked, type: read.type, ...(read.depth === undefined ? {} : { depth: read.depth }) },
              time,
            );
      const { columns, rows, warnings } = rowsOf(answer, read);
      return {
        results: [
          rowsSource(
            columns.map((name) => ({ name })),
            rows,
            rows.length,
          ),
        ],
        warnings,
        executionTimeMs: Date.now() - started,
        pageApplied: false,
      };
    } catch (error) {
      throw readFailure(error, session, read.paths, time);
    }
  });
}
