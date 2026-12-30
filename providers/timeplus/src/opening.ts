/** What an open asks: who signed in, on which version, and what this user may change. It carries no setting itself. */
import { ask } from "./answer";
import type { Send, SettingsLevel } from "./client";
import { configError, hasCode, notProton } from "./errors";
import { shownSentence } from "./shown";

export interface ServerFacts {
  /** The version, or a word for one that is not written as Proton writes its own. */
  readonly version: string;
  readonly level: SettingsLevel;
}

const VERSION = /^\d{1,4}(?:\.\d{1,4}){1,3}(?:-[A-Za-z0-9.]{1,20})?$/;
const OPENING =
  "SELECT version() AS version, get_setting('readonly') AS level, get_setting('query_mode') AS query_mode";
const WAITS_HERE =
  "This user may change no setting, so on this port a read would wait for new rows without end. Use port 8123.";
const MAX_SHOWN = 100;

export async function readFacts(send: Send, database: string | undefined): Promise<ServerFacts> {
  const [row] = await ask(send, OPENING).catch((error: unknown) => {
    // Without a database in the connection the user's own is missing, which the server's words say.
    if (database === undefined || !hasCode(error, 81)) throw error;
    throw configError(shownSentence(`There is no database ${database.slice(0, MAX_SHOWN)}.`));
  });
  const { version, level, query_mode: mode } = row ?? {};
  if (typeof version !== "string" || (level !== 0 && level !== 1 && level !== 2)) throw notProton();
  if (level === 1 && mode !== "table" && mode !== "snapshot") throw configError(WAITS_HERE);
  return { version: VERSION.test(version) ? version : "of an unknown version", level };
}
