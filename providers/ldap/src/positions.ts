/**
 * The results a session can go on with, so that "Load more" continues where a page stopped. A server's place in an
 * answer belongs to the connection it was read on, so each result that is not read to its end owns that connection. What
 * is held is bounded in results, in memory and in time, and a result that is let go ends its connection.
 *
 * A page that can no longer be continued is refused before anything is sent: an answer that is begun again may have
 * other entries by then, and a server may take a place it does not know for the beginning.
 */
import { BOUNDS } from "./bounds";
import type { Connection } from "./connection";
import { LdapError } from "./errors";
import type { Entry } from "./messages";
import type { Elsewhere } from "./notices";
import type { Cut } from "./search";

/** What an answer goes on with behind the entries that were read. */
export interface Rest {
  readonly connection: Connection;
  readonly cookie: Buffer;
}

/** One part of a result, its place there, and what is known of the whole. */
export interface Part {
  /** The number of its first entry among the result's. */
  readonly from: number;
  readonly entries: readonly Entry[];
  /** Undefined behind the last part. */
  readonly rest: Rest | undefined;
  /** What ended the answer before its last entry. */
  readonly cut: Cut | undefined;
  /** Whether the answer ends at the number the command names, and whether more is known to follow. */
  readonly atMost: "may" | "has" | undefined;
  /** The parts of the whole answer that stand at other addresses. */
  readonly elsewhere: Elsewhere;
  /** About what it takes in memory. */
  readonly weight: number;
}

export interface Position extends Part {
  /** The editor's text, by which a later page finds this one. */
  readonly statement: string;
}

export interface Positions {
  /** Holds `position` in the place of the one its result had. */
  keep(position: Position): void;
  /**
   * The part of `statement` that holds row `offset` or ends before it, which is the caller's from then on: two pages
   * cannot be read on one connection at once.
   */
  claim(statement: string, offset: number): Position;
  drop(statement: string): void;
  /** Lets go of all. */
  clear(): void;
}

const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again, the server ended it, ten minutes passed or other results took its place. Run the statement again.";

interface Held {
  readonly position: Position;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createPositions(heldMs: number = BOUNDS.heldMs): Positions {
  /** Newest first. */
  let held: readonly Held[] = [];

  function letGo(out: readonly Held[]): void {
    for (const { position, timer } of out) {
      clearTimeout(timer);
      position.rest?.connection.close();
    }
  }

  function drop(statement: string): void {
    const out = held.filter(({ position }) => position.statement === statement);
    held = held.filter(({ position }) => position.statement !== statement);
    letGo(out);
  }

  return {
    keep(position) {
      drop(position.statement);
      const timer = setTimeout(() => drop(position.statement), heldMs);
      // The session alone does not keep a process alive.
      timer.unref();
      let weight = 0;
      const all = [{ position, timer }, ...held];
      held = all.slice(0, BOUNDS.heldResults).filter((each) => {
        weight += each.position.weight;
        // The newest stays whatever its size: it is what the user sees, and one answer is bounded by itself.
        return each.position === position || weight <= BOUNDS.heldBytes;
      });
      letGo(all.filter((each) => !held.includes(each)));
    },
    claim(statement, offset) {
      const found = held.find(({ position }) => position.statement === statement);
      const from = found?.position.from ?? 0;
      const isHeld = found !== undefined && from <= offset && offset <= from + found.position.entries.length;
      if (!isHeld || found.position.rest?.connection.isOpen === false) {
        throw new LdapError("offset-unsupported", NOT_HELD);
      }
      held = held.filter((each) => each !== found);
      clearTimeout(found.timer);
      return found.position;
    },
    drop,
    clear() {
      const out = held;
      held = [];
      letGo(out);
    },
  };
}
