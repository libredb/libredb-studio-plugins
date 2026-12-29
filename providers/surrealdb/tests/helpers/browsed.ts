/** A session of each kind of user on a server that replays what a version answered to the same user. */
import { replay, treeCaptures } from "./captures";
import { startServer } from "./fake-server";
import { callContext, impl, openOn } from "./served";

export const USERS = Object.freeze({
  root: { user: "studio" },
  "root viewer": { user: "rootviewer", password: "viewer" },
  "namespace editor": { user: "nseditor", password: "editor", signIn: "namespace" },
  "database viewer": { user: "dbviewer", password: "viewer", signIn: "database" },
});
export type As = keyof typeof USERS;

export async function browsed(version: string, as: As = "root", fields: Readonly<Record<string, unknown>> = {}) {
  const server = await startServer({ version: `surrealdb-${version}`, query: replay(treeCaptures(version), as) });
  const own = { database: "shop", schema: "live", ...USERS[as], ...fields };
  const session = await openOn(server.port, own, { readOnly: true });
  server.received.length = 0;
  // oxlint-disable-next-line typescript/no-explicit-any -- each test names the member of the answer it reads.
  const tree = (request: object): Promise<any> => impl.objects!.tree!(session, request as never, callContext());
  return { server, session, tree };
}
