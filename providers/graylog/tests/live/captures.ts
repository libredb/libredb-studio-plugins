/**
 * Writes the fixtures the package's tests replay: what the servers answered to the requests the package itself sends,
 * and their refusals, each as the text the server sent. The package runs here against a pass-through that writes each
 * exchange down, so a fixture holds no request another client made up, but for two
 * refusals this store has no cause for, which are asked for directly.
 *
 * The times are the run's, so the seed's moment is written beside them.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exchange } from "../helpers/captures";
import { callContext, openContext, rowsOf, served } from "../helpers/served";
import { statementsOf } from "../helpers/statements";
import type { Seeded } from "./seed";
import { ask, limitRange, type Servers } from "./stack";

/** Hands each request on to `port` and keeps what was asked and answered. */
function passThrough(port: number) {
  const exchanges: Exchange[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const sent = await request.text();
      const headers = new Headers(request.headers);
      headers.delete("host");
      headers.set("accept-encoding", "identity");
      const answer = await fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
        method: request.method,
        headers,
        ...(sent === "" ? {} : { body: sent }),
      });
      const text = await answer.text();
      const type = answer.headers.get("content-type");
      exchanges.push({
        path: pathname,
        ...(sent === "" ? {} : { body: JSON.parse(sent) as unknown }),
        status: answer.status,
        type,
        text,
      });
      return new Response(text, { status: answer.status, headers: type === null ? {} : { "content-type": type } });
    },
  });
  return { port: server.port as number, exchanges, stop: () => server.stop(true) };
}

export async function capture(servers: Servers, seeded: Seeded): Promise<void> {
  const { now, streams, user, lonely, password } = seeded;
  const direct = passThrough(servers.main);
  const gate = passThrough(servers.gate);
  const record = served();
  const answers: Record<string, Exchange[]> = {};
  const refusals: Record<string, Exchange> = {};
  const connect = async (of: { port: number }, fields: object = {}) =>
    (await record.open(openContext(of.port, { connection: { user, password, ...fields } }))).handle;
  /** Keeps what was exchanged while `work` ran. */
  const keep = async (what: string, work: () => Promise<unknown> | undefined) => {
    direct.exchanges.length = 0;
    await work();
    answers[what] = [...direct.exchanges];
  };
  /** Keeps the last refusal of `work`, which has to fail. */
  const refused = async (what: string, from: typeof direct, work: () => Promise<unknown>) => {
    from.exchanges.length = 0;
    const answered = await work().then(
      () => true,
      () => false,
    );
    const last = from.exchanges.findLast(({ path }) => !path.endsWith("/health"));
    if (answered || last === undefined) throw new Error(`${what} was not refused`);
    refusals[what] = last;
  };
  const run = (session: Awaited<ReturnType<typeof connect>>, statement: string) =>
    record.console
      .execute(session, { statement, page: { limit: 501, offset: 0 } }, callContext({ deadlineMs: 60_000 }))
      .then(rowsOf);

  const handle = await connect(direct);
  answers.open = [...direct.exchanges];
  const tree = (request: object) => () => record.objects?.tree?.(handle, request as never, callContext());
  await keep("streams", tree({ action: "list", kind: "stream", container: [] }));
  await keep("fields of Shop", tree({ action: "describe", kind: "stream", path: [streams.Shop] }));
  await keep("overview", () => record.monitoring?.panel?.(handle, { panel: "overview" } as never, callContext()));
  for (const [what, statement] of Object.entries(statementsOf(now))) {
    // oxlint-disable-next-line no-await-in-loop -- one statement at a time, so each keeps its own requests.
    await keep(what, () => run(handle, statement));
  }

  const all = "since=1d";
  const refusing: Record<string, string> = {
    "a stream of others": `# ${all} streams=${streams.Private}\n*`,
    "two streams of others": `# ${all} streams=${streams.Private},00000000000000000000000f\n*`,
    "a bracket left open": `# ${all}\nsource:(shop`,
    "a range left open": `# ${all}\ntook_ms:[1 TO`,
    "a word that begins with a star": `# ${all}\n*rder`,
    "more parts than the storage takes": `# ${all}\n${Array.from({ length: 1_500 }, (_, at) => `a${at}`).join(" ")}`,
    "a figure over text": `# ${all} metrics=avg:path\n*`,
    "a group by full text": `# ${all} groups=message\n*`,
  };
  for (const [what, statement] of Object.entries(refusing)) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await refused(what, direct, () => run(handle, statement)).catch((error: unknown) => {
      // A version may take what another refuses, which is then no refusal of it.
      console.log(`      ${(error as Error).message}`);
    });
  }
  await refused("a wrong password", direct, () => connect(direct, { password: "wrong" }));
  const unread = await connect(direct, { user: lonely });
  await refused("a sign-in without a stream", direct, () => run(unread, `# ${all}\n*`));
  await refused("another path", direct, () => connect(direct, { apiPath: "/other" }));
  const behind = await connect(gate, { apiPath: "/plain" });
  await refused("a header that is taken out", gate, () => run(behind, `# ${all}\n*`));
  await limitRange(servers, "PT1H");
  await refused("a range that is too long", direct, () => run(handle, `# since=2h\n*`));
  await limitRange(servers, "PT0S");
  /** Keeps what the server answers to a request the package does not send to this store. */
  const asked = async (what: string, body: object) => {
    const path = "views/search/sync";
    const answer = await ask(servers, path, body, { who: [user, password] });
    const text = await answer.text();
    refusals[what] = {
      path: `/api/${path}`,
      body,
      status: answer.status,
      type: answer.headers.get("content-type"),
      text,
    };
  };
  await asked("a member nobody knows", { queries: [], nosuch: 1 });
  // The package asks for so few groups that only a store of several shards refuses them, and this one has one.
  direct.exchanges.length = 0;
  await run(handle, `# since=10000s step=1s groups=path,severity,region\nsource:shop`);
  const steps = direct.exchanges.find(({ path }) => path.endsWith("/search/sync"))?.body as {
    queries: { search_types: { row_groups: { limit?: number }[] }[] }[];
  };
  for (const { search_types: types } of steps.queries) {
    for (const { row_groups: groups } of types) (groups[0] as { limit?: number }).limit = 24;
  }
  await asked("too many steps and groups", steps);
  for (const each of [handle, unread, behind]) {
    // oxlint-disable-next-line no-await-in-loop -- one session at a time.
    await record.close(each, callContext());
  }
  await Promise.all([direct.stop(), gate.stop()]);

  const directory = join(import.meta.dir, "..", "fixtures", `graylog-${servers.version}`);
  mkdirSync(directory, { recursive: true });
  const write = (name: string, of: object) =>
    writeFileSync(join(directory, `${name}.json`), `${JSON.stringify({ now, ...of }, null, 2)}\n`);
  write("answers", answers);
  write("refusals", refusals);
}
