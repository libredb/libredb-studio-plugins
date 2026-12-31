/** The commands Studio writes for a service, a node or a key, and the package's function table. */
import { quoteShellWord } from "@libredb/provider-sdk/console";
import { consulConfirmation } from "./confirmation";

/** `name` as the one word behind `command`. One that looks like a flag stands behind the end of the flags. */
const written = (command: string, name: string): string =>
  `${command} ${name.startsWith("-") ? "-- " : ""}${quoteShellWord(name)}`;

const consulServiceRequest = ([name = ""]: readonly string[]): string => written("health service", name);

/** The command of a row's action, called with an action and a kind the manifest states. */
function consulRowAction(
  [name = ""]: readonly string[],
  actionId: string,
  { kind }: { readonly kind: string },
): string {
  const actions: Readonly<Record<string, string>> = {
    "checks service": "health checks",
    "checks node": "health node",
    "read key": "kv get",
  };
  const action = `${actionId} ${kind}`;
  if (!Object.hasOwn(actions, action)) throw new Error("Consul's rows have no such action.");
  return written(actions[action] as string, name);
}

/** The package's function table, by engine id and by the name the manifest states. */
export const CONSUL_FUNCTIONS = Object.freeze({
  consul: Object.freeze({ consulServiceRequest, consulRowAction, consulConfirmation }),
});
