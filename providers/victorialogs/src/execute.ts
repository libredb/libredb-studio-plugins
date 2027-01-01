/** One run of the editor's text: lines page by page, or rows or a table over time whole. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { refusedBeforeSend } from "./errors";
import { type Read, readLines } from "./lines";
import type { Positions } from "./positions";
import { type LogRequest, readRequest } from "./request";
import { readRows } from "./rows";
import type { Run } from "./runs";
import { readSteps } from "./steps";

export interface RunInput {
  readonly send: Send;
  readonly sortsByStream: boolean;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

export type RunAnswer = Pick<ExecuteAnswer, "results" | "pageApplied" | "warnings">;

function read(input: RunInput, request: LogRequest): Promise<Read> {
  switch (request.form) {
    case "lines":
      return readLines({ ...input, request });
    case "rows":
      return readRows(input.send, request);
    case "steps":
      return readSteps(input.send, request);
  }
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  const { statement, run } = input;
  /** Whether a result is still read, which lets go of its run as it is closed. */
  let open = false;
  try {
    const request = readRequest(statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const { source, ...answer } = await read(input, request);
    open = request.form === "lines";
    return { results: [source], warnings: [], ...answer };
  } finally {
    if (!open) run.end();
  }
}
