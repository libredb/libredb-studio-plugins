/**
 * What the server says of its tasks: the table the editor reads, and one task as a write follows it. A task may hold
 * the settings it changes and what another service said of an embedder, so only the members named here are shown.
 */
import { type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { figureOf, isObject, type JsonObject, memberOf } from "./answer";
import type { Client, Send } from "./client";
import { asSentence, notMeilisearch } from "./errors";
import type { TasksRequest } from "./request";
import { shownSentence } from "./shown";

const COLUMNS = [
  "uid",
  "status",
  "type",
  "indexUid",
  "error",
  "details",
  "enqueuedAt",
  "startedAt",
  "finishedAt",
  "duration",
  "canceledBy",
  "batchUid",
].map((name) => ({ name }));

/** The members of a task's details that are shown. */
const DETAILS: ReadonlySet<string> = new Set([
  "receivedDocuments",
  "indexedDocuments",
  "providedIds",
  "deletedDocuments",
  "editedDocuments",
  "originalFilter",
  "primaryKey",
  "matchedTasks",
  "canceledTasks",
  "deletedTasks",
  "swaps",
  "displayedAttributes",
  "searchableAttributes",
  "filterableAttributes",
  "sortableAttributes",
  "rankingRules",
]);
const MAX_NAMES_SHOWN = 10;
/** An error about another service, which is shown by its code alone. */
const OF_ANOTHER_SERVICE = /embed|remote|network|webhook|chat|s3_/i;
/** The codes of an error in a request or its documents, whose text may name an index or a document of any name. */
const OF_THE_REQUEST = /^ \((?:invalid|missing|index|max|document)_/;
const NOT_SHOWN = "The server's text about another service is not shown.";

export type Shows = Client["shows"];

/** Why a task failed, in the server's words where they may be shown, or undefined where it did not. */
export function failureOf(task: unknown, shows: Shows): string | undefined {
  const error = memberOf(task, "error");
  if (!isObject(error)) return undefined;
  const { message, code } = error;
  const named = typeof code === "string" && /^[a-z0-9_]{1,80}$/.test(code) ? ` (${code})` : "";
  const said = typeof message === "string" && message !== "" ? message : "The server gave no reason.";
  const hidden = OF_ANOTHER_SERVICE.test(named) || (!OF_THE_REQUEST.test(named) && OF_ANOTHER_SERVICE.test(said));
  const sentence = asSentence(hidden ? NOT_SHOWN : shows(said));
  return `${sentence.slice(0, -1)}${named}${sentence.slice(-1)}`;
}

/** The details of a task that are shown, and the names of the others that say something. */
function detailsOf(details: unknown): { readonly shown: JsonObject | null; readonly others: readonly string[] } {
  if (!isObject(details)) return { shown: null, others: [] };
  const members = Object.entries(details);
  return {
    shown: Object.fromEntries(members.filter(([name]) => DETAILS.has(name))),
    others: members.flatMap(([name, value]) => (DETAILS.has(name) || value === null ? [] : [name])),
  };
}

export async function readTasks(
  send: Send,
  { params, limit }: TasksRequest,
  shows: Shows,
): Promise<{ readonly result: ResultSource; readonly notices: readonly string[] }> {
  const { body } = await send({ route: "tasks", params: { ...params, limit: String(limit) } });
  const tasks = memberOf(body, "results");
  if (!Array.isArray(tasks) || tasks.length > limit || !tasks.every(isObject)) throw notMeilisearch();
  const others = new Set<string>();
  const rows = tasks.map((task: JsonObject) =>
    COLUMNS.map(({ name }) => {
      if (name === "error") return failureOf(task, shows) ?? null;
      if (name !== "details") return memberOf(task, name);
      const { shown, others: more } = detailsOf(task.details);
      for (const other of more) others.add(other);
      return shown;
    }),
  );
  const older = figureOf(memberOf(body, "next")) !== undefined;
  const names = [...others].slice(0, MAX_NAMES_SHOWN).map((name) => shownSentence(name.slice(0, 64)));
  return {
    result: sparseRowsSource(COLUMNS, rows, older ? undefined : rows.length),
    notices: [
      ...(names.length === 0 ? [] : [`Details that may hold a credential are not shown: ${names.join(", ")}.`]),
      ...(older ? ["Older tasks are not shown. Raise limit, or name statuses, types or indexUids."] : []),
    ],
  };
}

/** One task as a write follows it. */
export interface Task {
  readonly status: "enqueued" | "processing" | "succeeded" | "failed" | "canceled";
  readonly details: JsonObject;
  readonly duration: unknown;
  readonly failure: string | undefined;
}

const STATES: readonly unknown[] = ["enqueued", "processing", "succeeded", "failed", "canceled"];

export const isOver = ({ status }: Task): boolean => status !== "enqueued" && status !== "processing";

export async function readTask(send: Send, uid: number, shows: Shows): Promise<Task> {
  const { body } = await send({ route: "task", task: uid });
  const status = memberOf(body, "status");
  if (!STATES.includes(status) || figureOf(memberOf(body, "uid")) !== uid) throw notMeilisearch();
  const details = memberOf(body, "details");
  return {
    status: status as Task["status"],
    details: isObject(details) ? details : {},
    duration: memberOf(body, "duration"),
    failure: failureOf(body, shows),
  };
}
