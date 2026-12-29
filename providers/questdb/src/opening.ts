/** What an open asks: what the server states of itself, which needs no sign-in, and then one read, which does. */
import { ask, isObject, memberOf } from "./answer";
import type { Send } from "./client";
import { notQuestdb } from "./errors";

export interface ServerSettings {
  /** The version, or a word for one that is not written as QuestDB writes its own. */
  readonly version: string;
  /** Whether everyone who reaches the port may do everything. */
  readonly open: boolean;
  /** Whether the server says that it takes no writes over HTTP. */
  readonly takesNoWrites: boolean;
}

const VERSION = /^\d{1,4}(?:\.\d{1,4}){1,3}(?:-[A-Za-z0-9.]{1,20})?$/;

export function settingsOf(body: unknown): ServerSettings {
  // The oldest servers answer the settings themselves, and the others under a name.
  const config = memberOf(body, "config") ?? body;
  if (!isObject(config)) throw notQuestdb();
  const version = config["release.version"];
  if (typeof version !== "string") throw notQuestdb();
  const writes = config["accepting.writes"];
  return {
    version: VERSION.test(version) ? version : "of an unknown version",
    open: config["release.type"] === "OSS" && config["acl.enabled"] !== true,
    takesNoWrites: Array.isArray(writes) && !writes.includes("http"),
  };
}

export async function readSettings(send: Send): Promise<ServerSettings> {
  const settings = settingsOf((await send({ route: "settings" })).body);
  await ask(send, "SELECT 1");
  return settings;
}
