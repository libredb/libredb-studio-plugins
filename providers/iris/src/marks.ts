/**
 * The marks of a connection's statements. A mark stands in a comment behind a statement, and the server keeps it, so a
 * stop finds the statement by it and no other person's. A connection has as many as it sends requests at once, and
 * takes one of them again and again, since the server keeps an entry for each text and each mark.
 */
import { randomBytes } from "node:crypto";
import { MAX_IN_FLIGHT } from "./client";
import { IrisError } from "./errors";

export interface Mark {
  readonly text: string;
  /** Hands the mark back. One whose statement may still run is not used again: its place gets another. */
  release(mayStillRun: boolean): void;
}

export interface Marks {
  /** The next free mark; waits for one until `signal` fires. */
  take(signal: AbortSignal): Promise<Mark>;
}

const newText = (place: number): string => `studio-${randomBytes(8).toString("hex")}-${place}`;

export function createMarks(): Marks {
  const free = Array.from({ length: MAX_IN_FLIGHT }, (_, at) => newText(at + 1));
  const waiting: ((text: string) => void)[] = [];

  const markOf = (text: string): Mark => {
    let held = true;
    return {
      text,
      release(mayStillRun) {
        if (!held) return;
        held = false;
        const next = mayStillRun ? newText(Number(text.at(-1))) : text;
        const first = waiting.shift();
        if (first === undefined) free.push(next);
        else first(next);
      },
    };
  };

  return {
    async take(signal) {
      const text = free.shift();
      if (text !== undefined) return markOf(text);
      return new Promise<Mark>((resolve, reject) => {
        const give = (given: string): void => {
          signal.removeEventListener("abort", leave);
          resolve(markOf(given));
        };
        const leave = (): void => {
          waiting.splice(waiting.indexOf(give), 1);
          reject(new IrisError("cancelled", "The request was cancelled.", { neverSent: true }));
        };
        if (signal.aborted) {
          reject(new IrisError("cancelled", "The request was cancelled.", { neverSent: true }));
          return;
        }
        waiting.push(give);
        signal.addEventListener("abort", leave, { once: true });
      });
    },
  };
}
