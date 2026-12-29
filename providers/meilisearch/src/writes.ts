/**
 * A write of the editor. The server accepts it as a task and carries it out later, so the run follows the task to its
 * end and answers what became of it. An index that is not there is looked for first, since the server would make it
 * under the name as it was typed.
 */
import { type ResultSource, rowsSource } from "@libredb/provider-sdk/calls";
import { figureOf, memberOf } from "./answer";
import type { Send } from "./client";
import { refusesIds } from "./documents-form";
import {
  beforeWrite,
  hasStatus,
  isPermissionRefusal,
  isSessionClosed,
  MAY_HAVE_RUN,
  MeilisearchError,
  notMeilisearch,
} from "./errors";
import type { WriteRequest } from "./request";
import type { MeilisearchRequest } from "./routes";
import { pauses, stopTask } from "./stop";
import { isOver, readTask, type Shows, type Task } from "./tasks";

export interface WriteInput {
  /** Sends within the call's time, ended by a stop. */
  readonly send: Send;
  /** Sends within `ms` of now, whatever stopped the run. */
  readonly after: (ms: number) => Send;
  /** Fires where the run is cancelled or its caller goes, and never for a failure or the end of its time. */
  readonly stop: AbortSignal;
  /** How long the end of the task may be waited for. */
  readonly waitMs: number;
  readonly shows: Shows;
}

export interface Written {
  readonly result: ResultSource;
  readonly notices: readonly string[];
}

/** The index's primary key, null where it has none yet, or undefined where this key may not look at the index. */
async function primaryKeyOf(send: Send, { index, operation }: WriteRequest): Promise<string | null | undefined> {
  try {
    const { body } = await beforeWrite(send({ route: "index", index }));
    const key = memberOf(body, "primaryKey");
    if (key !== null && typeof key !== "string") throw notMeilisearch();
    return key;
  } catch (error) {
    if (isPermissionRefusal(error)) return undefined;
    if (operation === "delete" || !hasStatus(error, 404) || error.kind !== "query") throw error;
    throw new MeilisearchError(
      "query",
      `The index "${index}" does not exist, and ${operation} would make it. Check the name. Nothing was written.`,
    );
  }
}

function requestOf(request: WriteRequest): MeilisearchRequest {
  const { index } = request;
  if (request.operation !== "delete") {
    return { route: request.operation, index, body: JSON.stringify(request.documents) };
  }
  return request.ids === undefined
    ? { route: "deleteFilter", index, body: JSON.stringify({ filter: request.filter }) }
    : { route: "deleteIds", index, body: JSON.stringify(request.ids) };
}

/** What the wait for a task came to: the task as it was last seen, and what kept the run from its end. */
interface Followed {
  readonly task: Task | undefined;
  readonly kept?: "time" | "unread" | "permission";
}

/** Ends with the pause or with the stop, whichever is first. */
function pauseOf(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      stop.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    stop.addEventListener("abort", end, { once: true });
  });
}

async function follow(uid: number, { send, after, stop, waitMs, shows }: WriteInput): Promise<Followed> {
  const until = performance.now() + waitMs;
  let task: Task | undefined;
  for (const pause of pauses()) {
    // oxlint-disable-next-line no-await-in-loop -- the run ends with this.
    if (stop.aborted) return { task: await stopTask({ uid, after, shows }) };
    let read = false;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one look after another, until the task is over.
      task = await readTask(send, uid, shows);
      if (isOver(task)) return { task };
      read = true;
    } catch (error) {
      if (isPermissionRefusal(error)) return { task, kept: "permission" };
      if (isSessionClosed(error)) return { task, kept: "unread" };
      // A look that failed is no word about the task, and the next one may succeed.
    }
    if (!stop.aborted && performance.now() + pause > until) return { task, kept: read ? "time" : "unread" };
    // oxlint-disable-next-line no-await-in-loop -- the pause between two looks.
    await pauseOf(pause, stop);
  }
  throw new Error("The pauses have no end");
}

/** The figures of the row, by what the operation tells of itself. */
function figuresOf(request: WriteRequest): readonly (readonly [string, string])[] {
  if (request.operation !== "delete") {
    return [
      ["received", "receivedDocuments"],
      ["indexed", "indexedDocuments"],
    ];
  }
  const deleted = ["deleted", "deletedDocuments"] as const;
  return request.ids === undefined ? [deleted] : [["provided", "providedIds"], deleted];
}

/** What is said beside the row of a task whose end the run did not see. */
function keptNotice(uid: number, kept: NonNullable<Followed["kept"]>): string {
  const ask = `Ask for it with {"tasks": {"uids": [${uid}]}}.`;
  if (kept === "permission") return `This key may not read tasks, so what became of task ${uid} is not known.`;
  return kept === "time"
    ? `Task ${uid} is not over yet. ${ask}`
    : `Task ${uid} could not be read, so what became of it is not known. ${ask}`;
}

export async function writeDocuments(input: WriteInput, request: WriteRequest): Promise<Written> {
  const { send, stop } = input;
  const key = await primaryKeyOf(send, request);
  if (typeof key === "string" && request.operation !== "delete") {
    const refused = refusesIds(request.documents, key);
    if (refused !== undefined) throw new MeilisearchError("query", `${refused} Nothing was written.`);
  }
  const { body } = await send(requestOf(request));
  const uid = figureOf(memberOf(body, "taskUid"));
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0) throw new MeilisearchError("database", MAY_HAVE_RUN);

  const { task, kept } = await follow(uid, input);
  const nothing = request.operation === "delete" ? "Nothing was deleted" : "Nothing of it was stored";
  if (task?.status === "failed") {
    throw new MeilisearchError("query", `${task.failure ?? "The task failed."} ${nothing} (task ${uid}).`);
  }
  if (task?.status === "canceled") {
    throw new MeilisearchError(
      "cancelled",
      stop.aborted ? `Task ${uid} was cancelled. ${nothing}.` : `Another client cancelled task ${uid}. ${nothing}.`,
    );
  }
  const figures = figuresOf(request);
  const done = task?.status === "succeeded";
  const columns = ["task", "status", ...figures.map(([name]) => name), "duration"].map((name) => ({ name }));
  const cells = figures.map(([, member]) => (done ? (figureOf(task.details[member]) ?? null) : null));
  const row = [uid, task?.status ?? "enqueued", ...cells, done ? (task.duration ?? null) : null];
  const notLooked =
    key === undefined && request.operation !== "delete"
      ? [`This key may not look at indexes, so it is not known whether "${request.index}" was there before.`]
      : [];
  return {
    result: rowsSource(columns, [row], 1),
    notices: [...notLooked, ...(kept === undefined ? [] : [keptNotice(uid, kept)])],
  };
}
