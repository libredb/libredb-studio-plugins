/**
 * One run of the editor's text: read, held to the connection's read-only mode, and sent by its operation. A query, a
 * view and a list of documents are read part by part (pages.ts); everything else is one request, answered whole.
 */
import {
  type ExecuteAnswer,
  type JsonCellText,
  type PageBound,
  type ResultSource,
  sparseRowsSource,
} from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject, memberOf } from "./answer";
import type { Answer, Send } from "./client";
import { createColumns } from "./columns";
import { asSentence, CouchdbError, notCouchdb, refusedBeforeSend } from "./errors";
import { fieldsLeftOut, NESTED, noticesOfRequest, openRevisions } from "./notices";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { quoted, wordsOf } from "./refusals";
import { type EditorRequest, readRequest } from "./request";
import { cellsOf, objectsOf } from "./rows";
import type { Run } from "./runs";
import { refuseWrite } from "./write-policy";
import { writeDocuments } from "./writes";

export interface RunInput {
  readonly send: Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly readOnly: boolean;
  readonly secretForms: readonly string[];
  readonly statement: string;
  readonly page: PageBound;
}

/** The most revisions of one document a read shows. */
const MAX_REVISIONS = 1_000;
const TOO_MANY_REVISIONS = "This document has more than 1,000 open revisions. Ask for one with rev.";
const NO_DOCUMENT = "This database has no document with that id, or not in that revision.";

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

/** An answer that is whole: its page is the statement's own, whatever Studio's was. */
function whole(result: ResultSource, messages: readonly string[]): RunAnswer {
  return { results: [result], warnings: messages.map((message) => ({ message })), pageApplied: false };
}

/** `whole` for documents, or for what is shown as one. */
function wholeRows(rows: readonly JsonObject[], messages: readonly string[]): RunAnswer {
  const columns = createColumns();
  const named = columns.add(rows);
  const texts: JsonCellText[] = [];
  const source = sparseRowsSource(named, cellsOf(rows, columns.names(), 0, texts), rows.length);
  const result = texts.length === 0 ? source : Object.freeze({ ...source, jsonTexts: texts });
  return whole(result, [...messages, ...fieldsLeftOut(columns.leftOut())]);
}

const nested = ({ cut }: Answer): readonly string[] => (cut ? [NESTED] : []);

/**
 * One document, in each of its open revisions, or in the one that is named. The server answers the end of every branch,
 * the deleted ones too, which no other read shows.
 */
async function get({ send, secretForms }: RunInput, { db, body }: EditorRequest): Promise<RunAnswer> {
  const answer = await send({
    route: "revisions",
    db,
    body: JSON.stringify({ docs: [body] }),
    ...(Object.hasOwn(body, "rev") ? {} : { remedy: "Ask for one revision with rev." }),
  });
  const [result] = objectsOf(answer.body, "results", 1);
  const revisions = objectsOf(result, "docs");
  const ends = revisions.map((each) => memberOf(each, "ok")).filter(isObject);
  const documents = Object.hasOwn(body, "rev") ? ends : ends.filter((each) => each._deleted !== true);
  const [deleted] = ends;
  if (documents.length === 0 && deleted !== undefined) {
    const rev = quoted(deleted._rev, secretForms) ?? "not named";
    throw new CouchdbError("query", `This document is deleted. Its last revision is ${asSentence(rev)}`);
  }
  if (documents.length === 0) {
    const error = memberOf(revisions[0], "error");
    if (!isObject(error)) throw notCouchdb();
    const words = asSentence(wordsOf(error, secretForms) ?? "the server gave no reason");
    throw new CouchdbError("query", error.error === "not_found" ? NO_DOCUMENT : `The document was not read: ${words}`);
  }
  if (documents.length > MAX_REVISIONS) throw new CouchdbError("byte-budget-refusal", TOO_MANY_REVISIONS);
  const conflicts = documents.length > 1 ? [openRevisions(documents.length)] : [];
  return wholeRows(documents, [...conflicts, ...nested(answer)]);
}

/** Which index the server takes for a query, as the server says it. */
async function explain({ send }: RunInput, request: EditorRequest): Promise<RunAnswer> {
  const { db, partition, limit, skip, body } = request;
  const bounds = { ...(limit === undefined ? {} : { limit }), ...(skip === undefined ? {} : { skip }) };
  const answer = await send({ route: "explain", db, partition, body: JSON.stringify({ ...body, ...bounds }) });
  if (!isObject(answer.body)) throw notCouchdb();
  return wholeRows([answer.body], [...noticesOfRequest(request), ...nested(answer)]);
}

async function send(input: RunInput, request: EditorRequest): Promise<RunAnswer> {
  switch (request.operation) {
    case "find":
    case "view":
    case "all_docs": {
      const { result, notices } = await pagedRead({ ...input, request, text: input.statement });
      return { ...whole(result, notices), pageApplied: !("unlimited" in input.page) };
    }
    case "get":
      return get(input, request);
    case "explain":
      return explain(input, request);
    case "put":
    case "delete":
    case "bulk_docs": {
      const { result, notices } = await writeDocuments(input.send, request, input.secretForms);
      return whole(result, notices);
    }
  }
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  let open = false;
  try {
    const request = readRequest(input.statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    const refused = refuseWrite(request, input.readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const answer = await send(input, request);
    open = answer.results.some(({ runsWhole }) => runsWhole !== true);
    return answer;
  } finally {
    // A paged read lets go of its run as it is closed.
    if (!open) input.run.end();
  }
}
