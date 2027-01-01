/** One run of the editor's text: lines page by page, or a metric query whole. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { refusedBeforeSend } from "./errors";
import { type EntryLimit, readLines } from "./lines";
import { readMetric } from "./metrics";
import type { Positions } from "./positions";
import { readRequest } from "./request";
import type { Run } from "./runs";

export interface RunInput {
  readonly send: Send;
  readonly entryLimit: EntryLimit;
  readonly asksTwice: boolean;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

export type RunAnswer = Pick<ExecuteAnswer, "results" | "pageApplied" | "warnings">;

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  const { statement, send, run } = input;
  /** Whether a result is still read, which lets go of its run as it is closed. */
  let open = false;
  try {
    const request = readRequest(statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const { source, ...answer } = await (request.form === "lines"
      ? readLines({ ...input, request })
      : readMetric(send, request));
    open = request.form === "lines";
    return { results: [source], warnings: [], ...answer };
  } finally {
    if (!open) run.end();
  }
}
