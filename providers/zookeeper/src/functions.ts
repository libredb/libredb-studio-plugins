/** The commands Studio writes for a node, and the package's function table. */
import { quoteShellWord } from "@libredb/provider-sdk/console";
import { zookeeperConfirmation } from "./confirmation";

function zookeeperNodeRequest([path = ""]: readonly string[]): string {
  return `get ${quoteShellWord(path)}`;
}

const ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  children: "ls --data",
  read: "get",
  acl: "getAcl",
});

/** The command of a row's action, called with an action the manifest states. */
function zookeeperRowAction([path = ""]: readonly string[], actionId: string): string {
  if (!Object.hasOwn(ACTIONS, actionId)) throw new Error("The Keys panel of ZooKeeper has no such action.");
  return `${ACTIONS[actionId]} ${quoteShellWord(path)}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const ZOOKEEPER_FUNCTIONS = Object.freeze({
  zookeeper: Object.freeze({ zookeeperNodeRequest, zookeeperRowAction, zookeeperConfirmation }),
});
