/**
 * The notice of shards that are away. The server answers a read of a partitioned table with a success although a part
 * of it is out of reach, also where the read stands in an UPDATE, a DELETE or a CREATE TABLE AS, and so it does an
 * INSERT. So what it knows to be missing is asked for beside the statement.
 *
 * Which tables the text names is not looked at: the notice names those that miss something.
 */
import { ask, figureOf, type JsonObject } from "./answer";
import type { Client } from "./client";
import { isOutOfSight } from "./errors";
import { shownSentence } from "./shown";

const MAX_NAMED = 3;
const MISSING = `SELECT table_schema AS s, table_name AS t, max(partition_ident) AS p, sum(missing_shards) AS n FROM sys.health WHERE missing_shards > 0 GROUP BY 1, 2 ORDER BY 1, 2 LIMIT 21`;

/**
 * How long an answer holds for the connection, and one that names nothing, since a node can be lost any time; how long
 * an answer is waited for, and how long behind its statement.
 */
const KEPT_MS = 10_000;
const CLEAN_MS = 1_000;
const TIMEOUT_MS = 30_000;
const BEHIND_MS = 2_000;

/**
 * What a statement does to the tables it names. An UPDATE and a DELETE fail where a shard of their own table is away,
 * and go by what is left of a partitioned table they read.
 */
const READS: ReadonlySet<string> = new Set(["SELECT", "WITH", "VALUES", "UPDATE", "DELETE", "CREATE"]);
const STORES: ReadonlySet<string> = new Set(["INSERT", "COPY"]);

export interface Missing {
  /**
   * Asks beside a statement that begins with `word`, and answers what waits for the notice behind it: undefined where
   * nothing is missing that it could miss, or where the server does not say so in time.
   */
  beside(word: string): () => Promise<string | undefined>;
}

const listed = (client: Client, rows: readonly JsonObject[]): string => {
  const names = rows.slice(0, MAX_NAMED).map(({ s, t, n }) => {
    const count = figureOf(n) ?? 0;
    return `${shownSentence(client.filtered(`${s}.${t}`))} (${count.toLocaleString("en-US")} ${count === 1 ? "shard" : "shards"})`;
  });
  return `${names.join(", ")}${rows.length > MAX_NAMED ? " and more" : ""}`;
};

const ofRead = (names: string): string =>
  `Shards of these partitioned tables are not available, so a read of them leaves out rows: ${names}.`;
const ofWrite = (names: string): string =>
  `Shards of these tables are not available, so a write to them can store less than was sent, and a read of them can leave out rows: ${names}. Compare the number of affected rows.`;

export function createMissing(client: Client): Missing {
  let asked: { readonly at: number; keptMs: number; readonly rows: Promise<readonly JsonObject[]> } | undefined;
  let isRefused = false;

  const look = (): Promise<readonly JsonObject[]> => {
    const now = performance.now();
    if (asked !== undefined && now - asked.at < asked.keptMs) return asked.rows;
    const bounds = { signal: AbortSignal.timeout(TIMEOUT_MS), timeoutMs: TIMEOUT_MS };
    const rows = ask((request) => client.send(request, bounds), MISSING).catch((error: unknown) => {
      isRefused = isOutOfSight(error);
      asked = undefined;
      return [];
    });
    const kept = { at: now, keptMs: KEPT_MS, rows };
    asked = kept;
    return rows.then((found) => {
      if (found.length === 0) kept.keptMs = CLEAN_MS;
      return found;
    });
  };

  return {
    beside(word) {
      const [reads, stores] = [READS.has(word), STORES.has(word)];
      if ((!reads && !stores) || isRefused) return async () => undefined;
      const looked = look();
      return async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<readonly JsonObject[]>((none) => {
          timer = setTimeout(none, BEHIND_MS, []);
        });
        const rows = await Promise.race([looked, late]);
        clearTimeout(timer);
        const those = stores ? rows : rows.filter(({ p }) => typeof p === "string" && p !== "");
        if (those.length === 0) return undefined;
        return (stores ? ofWrite : ofRead)(listed(client, those));
      };
    },
  };
}
