/**
 * One run of the editor's text: read, held to the connection's read-only mode, and sent by its operation. Documents and
 * hits are read part by part (pages.ts); facets, tasks and a write are answered whole.
 */
import type { ExecuteAnswer, PageBound, ResultSource } from "@libredb/provider-sdk/calls";
import type { Client, Send } from "./client";
import { documentsReader, readNamed } from "./documents";
import { refusedBeforeSend } from "./errors";
import { readFacets } from "./facets";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { type EditorRequest, type ReadRequest, readRequest } from "./request";
import type { Run } from "./runs";
import { hitsOf } from "./search";
import { readTasks } from "./tasks";
import { refuseWrite } from "./write-policy";
import { writeDocuments, type WriteInput } from "./writes";

export interface RunInput extends Pick<WriteInput, "send" | "after" | "stop" | "waitMs"> {
  readonly shows: Client["shows"];
  readonly positions: Positions;
  readonly run: Run;
  readonly readOnly: boolean;
  readonly statement: string;
  readonly page: PageBound;
}

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

function answered(result: ResultSource, notices: readonly string[], pageApplied: boolean): RunAnswer {
  return { results: [result], warnings: notices.map((message) => ({ message })), pageApplied };
}

/** An answer that is whole: its page is the statement's own, whatever Studio's was. */
const whole = ({ result, notices }: { readonly result: ResultSource; readonly notices: readonly string[] }) =>
  answered(result, notices, false);

async function readDocuments(input: RunInput, request: ReadRequest): Promise<RunAnswer> {
  const { send, run, page, statement: text, positions } = input;
  const said = request.notice === undefined ? [] : [request.notice];
  if (request.ids !== undefined) {
    const { result, notices } = await readNamed(send, request, request.ids);
    return whole({ result, notices: [...said, ...notices] });
  }
  const paged = { send, run, page, text, limit: request.limit };
  const start = () => documentsReader(send, request);
  const result = await pagedRead({ ...paged, narrowed: "fields", positions, start });
  return answered(result, said, !("unlimited" in page));
}

async function search(input: RunInput, request: ReadRequest): Promise<RunAnswer> {
  const { send, run, page, statement: text } = input;
  const said = request.notice === undefined ? [] : [request.notice];
  if (request.facets) {
    const { result, notices } = await readFacets(send, request);
    return whole({ result, notices: [...said, ...notices] });
  }
  const hits = hitsOf(send, request, "unlimited" in page ? 0 : page.offset);
  // A search for no hit is asked for all the same: it says how many match, and whether the request is right.
  if (request.limit === 0) await hits.reader.next(0, true);
  const start = async () => hits.reader;
  const paged = { send, run, page, text, limit: request.limit };
  const result = await pagedRead({ ...paged, narrowed: "attributesToRetrieve", positions: undefined, start });
  return answered(result, [...said, ...hits.notices()], !("unlimited" in page));
}

async function answerOf(input: RunInput, request: EditorRequest): Promise<RunAnswer> {
  switch (request.operation) {
    case "documents":
      return readDocuments(input, request);
    case "search":
      return search(input, request);
    case "tasks":
      return whole(await readTasks(input.send, request, input.shows));
    default:
      return whole(await writeDocuments(input, request));
  }
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  let open = false;
  try {
    const request = readRequest(input.statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const refused = refuseWrite(request, input.readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const answer = await answerOf(input, request);
    open = answer.results.some(({ runsWhole }) => runsWhole !== true);
    return answer;
  } finally {
    // A paged read lets go of its run as it is closed.
    if (!open) input.run.end();
  }
}
