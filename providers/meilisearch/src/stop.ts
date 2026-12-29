/**
 * What a stop does with a write the server has accepted: it asks once that the task be cancelled, and then looks what
 * became of it, since a task that has begun may be over before the cancel reaches it. Only a stop of the run leads
 * here, never a failure, and only from a write, so a connection that may not write asks for no cancel.
 */
import type { Send } from "./client";
import { isPermissionRefusal, MeilisearchError } from "./errors";
import { isOver, readTask, type Shows, type Task } from "./tasks";

const CANCEL_MS = 5_000;
/** How long the end of the task is waited for. One that waits behind a long one changes only when that is over. */
const AFTER_MS = 10_000;
const FIRST_PAUSE_MS = 10;
const LONGEST_PAUSE_MS = 500;

/** The pauses between two looks at a task: short at first, since most are over at once. */
export function* pauses(): Generator<number, never> {
  for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 1.5, LONGEST_PAUSE_MS)) yield pause;
}

export interface StopInput {
  readonly uid: number;
  /** Sends within `ms` of now, whatever stopped the run. */
  readonly after: (ms: number) => Send;
  readonly shows: Shows;
}

/** The task once it is over: carried out, failed, or cancelled as asked. Where that is not known, it says so. */
export async function stopTask({ uid, after, shows }: StopInput): Promise<Task> {
  let mayCancel = true;
  try {
    await after(CANCEL_MS)({ route: "cancelTask", params: { uids: String(uid) } });
  } catch (error) {
    // What became of the task is what counts, and a look at it says so.
    mayCancel = !isPermissionRefusal(error);
  }
  const until = performance.now() + (mayCancel ? AFTER_MS : 0);
  let mayRead = true;
  for (const pause of pauses()) {
    // oxlint-disable-next-line no-await-in-loop -- one look after another, until the task is over.
    const task = await readTask(after(CANCEL_MS), uid, shows).catch((error: unknown) => {
      mayRead = !isPermissionRefusal(error);
    });
    if (task !== undefined && isOver(task)) return task;
    if (!mayRead || performance.now() + pause > until) break;
    // oxlint-disable-next-line no-await-in-loop -- the pause between two looks.
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  const may = `task ${uid} may still be carried out.`;
  if (!mayCancel) throw new MeilisearchError("cancelled", `This key may not cancel tasks, so ${may}`);
  if (!mayRead) throw new MeilisearchError("cancelled", `This key may not read tasks, so ${may}`);
  throw new MeilisearchError("cancelled", `T${may.slice(1)} Ask for it with tasks.`);
}
