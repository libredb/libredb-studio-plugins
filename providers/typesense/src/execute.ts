/**
 * One run of the editor's text: read, and sent as a search. Hits are read part by part (pages.ts), and the counts of
 * facets are answered whole.
 */
import { type ExecuteAnswer, type PageBound, type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { refusedBeforeSend } from "./errors";
import { readFacets } from "./facets";
import { aboutRows, CUT } from "./notices";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { hitsReader, type PageSize } from "./reader";
import { readRequest, type SearchRequest } from "./request";
import type { Run } from "./runs";
import { searchFor } from "./search";

export interface RunInput {
  /** Sends within the execute call's time. */
  readonly send: Send;
  readonly positions: Positions;
  readonly pageSize: PageSize;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

function answered(result: ResultSource, notices: readonly string[], pageApplied: boolean): RunAnswer {
  return { results: [result], warnings: notices.map((message) => ({ message })), pageApplied };
}

/** A search for no hit, which says how many match and whether the request is right. */
async function countOnly(send: Send, request: SearchRequest): Promise<RunAnswer> {
  const [only] = (await searchFor(send, request, [{ offset: 0, limit: 0 }])).found;
  const about = aboutRows(request, { rows: [], found: only?.found ?? 0, isFirstPage: true });
  return answered(sparseRowsSource([], [], 0), only?.cut === true ? [...about, CUT] : about, false);
}

async function answerOf(input: RunInput, request: SearchRequest): Promise<RunAnswer> {
  const { send, run, page, statement: text, positions, pageSize } = input;
  if (request.facets) {
    const { result, notices } = await readFacets(send, request);
    return answered(result, notices, false);
  }
  if (request.limit === 0) return countOnly(send, request);
  const start = () => hitsReader(send, request, pageSize);
  const { source, first, found, notices } = await pagedRead({
    send,
    run,
    page,
    text,
    limit: request.limit,
    positions,
    start,
  });
  const isFirstPage = "unlimited" in page || page.offset === 0;
  const about = aboutRows(request, { rows: first, found, isFirstPage });
  return answered(source, [...about, ...notices], !("unlimited" in page));
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  let open = false;
  try {
    const request = readRequest(input.statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const answer = await answerOf(input, request);
    open = answer.results.some(({ runsWhole }) => runsWhole !== true);
    return answer;
  } finally {
    // A paged read lets go of its run as it is closed.
    if (!open) input.run.end();
  }
}
