/** The commands Studio writes for an object of the tree, and the package's function table. */
import { quoteShellWord } from "@libredb/provider-sdk/console";
import { spelled } from "./names";

/** `path` as the one word behind `command`. One that begins as an option does stands behind the end of the options. */
function written(command: string, [namespace = "", name = ""]: readonly string[]): string {
  // The tree holds the namespace as it is written already.
  const whole = `${namespace}.${spelled([name])}`;
  return `${command} ${whole.startsWith("-") ? "-- " : ""}${quoteShellWord(whole)}`;
}

const icebergDescribe = (path: readonly string[]): string => written("describe", path);

/** The command of a row's action, called with an action and a kind the manifest states. */
function icebergRowAction(path: readonly string[], actionId: string, { kind }: { readonly kind: string }): string {
  const actions: Readonly<Record<string, string>> = {
    "snapshots table": "snapshots",
    "refs table": "list-refs",
    "spec table": "spec",
    "properties table": "properties get table",
    "properties view": "properties get view",
  };
  const action = `${actionId} ${kind}`;
  if (!Object.hasOwn(actions, action)) throw new Error("Iceberg's rows have no such action.");
  return written(actions[action] as string, path);
}

/** The package's function table, by engine id and by the name the manifest states. */
export const ICEBERG_FUNCTIONS = Object.freeze({
  iceberg: Object.freeze({ icebergDescribe, icebergRowAction }),
});
