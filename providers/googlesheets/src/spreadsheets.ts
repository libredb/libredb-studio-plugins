/**
 * What a session holds of its spreadsheet for 60 seconds: the metadata, and the columns sampled for it, which expire
 * with it. Whoever finds that it no longer fits lets go of it, and the next caller asks Google anew.
 */
import type { Client } from "./client";
import { type Heads, readHeads } from "./heads";
import { readSpreadsheet, type Spreadsheet } from "./metadata";
import { createRefreshingValue, type RefreshingValue } from "./refresh";

const HELD_MS = 60_000;
/** Not the clock of the machine, which can be set back while names are held. */
const now = (): number => performance.now();
const ABOUT_MS = 30_000;
/** Two requests for cells, each with its own time. */
const HEADS_MS = 240_000;

export interface Held {
  readonly spreadsheet: Spreadsheet;
  readonly heads: RefreshingValue<Heads>;
}

export function createSpreadsheets({ send }: Client): RefreshingValue<Held> {
  return createRefreshingValue<Held>({
    earlyMs: 0,
    timeoutMs: ABOUT_MS,
    now,
    async refresh(signal) {
      const asked = now();
      const expiresAt = asked + HELD_MS;
      const body = await send({ operation: "about" }, { signal, deadline: Date.now() + ABOUT_MS });
      const spreadsheet = readSpreadsheet(body);
      const heads = createRefreshingValue<Heads>({
        earlyMs: 0,
        timeoutMs: HEADS_MS,
        now,
        async refresh(stop) {
          const bounds = { signal: stop, deadline: Date.now() + HEADS_MS };
          return { value: await readHeads(spreadsheet.sources, (request) => send(request, bounds)), expiresAt };
        },
      });
      return { value: { spreadsheet, heads }, expiresAt };
    },
  });
}
