/** The live checks of a cluster of three nodes, whose leader is stopped and started again, run by rqlite-live.ts. */
import { check, close, context, equal, finish, impl, type Loose, open, pause, readInput, refusal } from "./harness";
import { run, runtime, unhandled } from "./harness";
import { type Node, nodeAt } from "./node";
import { type Cluster, docker, type Member } from "./stack";

const { version, nodes } = readInput<Cluster>();
console.log(`a cluster of rqlite ${version} under ${runtime}`);

const at = (member: Member): Node => nodeAt(member.port);
const stateOf = async (member: Member): Promise<string> => ((await at(member).status()) as Loose).store.raft.state;

/** Waits until `holds` answers true, for at most a minute. */
async function until(what: string, holds: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 60_000;
  // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
  while (!(await holds().catch(() => false))) {
    if (Date.now() > end) throw new Error(`waited a minute for ${what}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(100);
  }
}

/** The leader and the two others, once the cluster has them. */
async function roles(): Promise<readonly [Member, Member, Member]> {
  let found: readonly Member[] = [];
  await until("a leader", async () => {
    const states = await Promise.all(nodes.map(stateOf));
    found = [
      ...nodes.filter((_, one) => states[one] === "Leader"),
      ...nodes.filter((_, one) => states[one] === "Follower"),
    ];
    return states.filter((state) => state === "Leader").length === 1 && found.length === 3;
  });
  return found as readonly [Member, Member, Member];
}

/** Starts the container again and waits for it. Docker may give it another port, so its member is read anew. */
async function startAgain(member: Member): Promise<void> {
  docker("start", member.container);
  (member as { port: number }).port = Number(
    docker("port", member.container, "4001/tcp").split("\n")[0]?.split(":").at(-1),
  );
  await until("the node", async () => (await at(member).query("SELECT 1")).length === 1);
}

const MAY_HAVE = "rqlite may have carried it out. Look before you run it again.";

await check("a write through a node that is not the leader is read right behind it, through each node", async () => {
  const members = await roles();
  const handles = await Promise.all(members.map(({ port }) => open(port)));
  const [leader, near, far] = handles as [Loose, Loose, Loose];
  await run(near, "CREATE TABLE behind(n)");
  for (let n = 1; n <= 20; n += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each read follows its write.
    equal((await run(near, `INSERT INTO behind VALUES (${n})`)).changed, 1);
    for (const own of [far, leader]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal((await run(own, "SELECT max(n) AS n FROM behind")).rows, [{ n }]);
    }
  }
  const { overview } = await impl.monitoring.panel(near, { panel: "overview" }, context());
  const metrics = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
  equal([metrics.role, metrics.nodes, /^n\d$/.test(metrics.leader)], ["Follower", "3 of 3", true]);
  await Promise.all(handles.map(close));
});

await check("the leader is stopped while 20 writes run through another node, and each is told right", async () => {
  const [leader, near] = await roles();
  await at(near).execute("CREATE TABLE lost(k INTEGER)");
  const own = await open(near.port);
  const told = Array.from({ length: 20 }, async (_, k) => {
    await pause(k * 25);
    return refusal(run(own, `INSERT INTO lost VALUES (${k})`));
  });
  await pause(200);
  docker("kill", leader.container);
  const said = await Promise.all(told);
  await until("another leader", async () => (await at(near).query("SELECT 1")).length === 1);
  const there = new Set((await at(near).query("SELECT k FROM lost")).map(([k]) => k));
  const counts = { done: 0, "open, there": 0, "open, not there": 0, "not done": 0 };
  for (const [k, words] of said.entries()) {
    if (words === "answered") {
      equal([k, there.has(k)], [k, true]);
      counts.done += 1;
    } else if (words.endsWith(MAY_HAVE)) counts[there.has(k) ? "open, there" : "open, not there"] += 1;
    else {
      equal([k, words.endsWith("Nothing was run."), there.has(k)], [k, true, false]);
      counts["not done"] += 1;
    }
  }
  await close(own);
  await startAgain(leader);
  return `${JSON.stringify(counts)}, told ${JSON.stringify([...new Set(said)])}`;
});

await check("without a leader nothing runs, and it is told", async () => {
  const [leader, near, far] = await roles();
  const own = await open(near.port);
  docker("stop", "--time", "1", leader.container, far.container);
  await until("the loss of the leader", async () => (await stateOf(near)) !== "Follower");
  const NO_LEADER = "The cluster has no leader, so rqlite answers no statement. Nothing was run.";
  await until("the word of it", async () => (await refusal(run(own, "SELECT 1"))) === NO_LEADER);
  equal(await refusal(run(own, "INSERT INTO behind VALUES (0)")), NO_LEADER);
  equal(await refusal(impl.health(own, context())), NO_LEADER);
  equal(await refusal(open(near.port)), NO_LEADER);
  await startAgain(leader);
  await startAgain(far);
  // The node first finds that its sockets to the leader are gone.
  await until("the leader's answer", async () => (await at(near).query("SELECT 1")).length === 1);
  equal(await at(near).query("SELECT count(*) FROM behind WHERE n = 0"), [[0]]);
  await close(own);
});

await check("a node that is silent is counted, and holds up no panel", async () => {
  const [, near, far] = await roles();
  const own = await open(near.port);
  docker("pause", far.container);
  try {
    await pause(500);
    const started = performance.now();
    const { cautions } = await impl.testConnection.check(own, context());
    const { overview } = await impl.monitoring.panel(own, { panel: "overview" }, context());
    const ms = performance.now() - started;
    equal(ms < 3_000, true);
    equal(
      cautions.find(({ id }: Loose) => id === "nodes-unreachable")?.text,
      "1 of 3 nodes of the cluster does not answer.",
    );
    equal(
      overview.metrics.find(({ id }: Loose) => id === "nodes"),
      { id: "nodes", label: "Nodes that answer", value: "2 of 3", status: "warning" },
    );
    return `${Math.round(ms)} ms for both`;
  } finally {
    docker("unpause", far.container);
    await close(own);
  }
});

await check("a read through another node ends at its time, there and here", async () => {
  const [, near] = await roles();
  const own = await open(near.port, {}, { statementTimeoutMs: 700 });
  const endless = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT count(*) FROM c";
  const started = performance.now();
  equal(/took longer than its time/.test(await refusal(run(own, endless))), true);
  equal(performance.now() - started < 2_000, true);
  await close(own);
});

await check("no failure was lost", async () => equal(unhandled.map(String), []));
finish();
