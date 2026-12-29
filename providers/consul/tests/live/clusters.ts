/** The live check of two datacenters, and of three servers of which two are stopped and started again (stack.ts). */
import { agentAt } from "./agent";
import { check, close, context, equal, finish, impl, type Loose, open, pause, readInput, refusal } from "./harness";
import { run, runtime, unhandled } from "./harness";
import { type Clusters, docker } from "./stack";

const { version, datacenters, servers } = readInput<Clusters>();
const [near, far] = datacenters;
const [first, ...others] = servers;
console.log(`Consul ${version} in clusters under ${runtime}`);
const NO_LEADER = "The datacenter has no leader now, so it answers only reads with -stale.";

await check("a connection is one datacenter, reached through the agent of another", async () => {
  await agentAt(far.port).put([["where", "dc2"]]);
  await agentAt(near.port).put([["where", "dc1"]]);
  const there = await open(near.port, { database: "dc2" });
  const here = await open(near.port);
  equal((await run(there, "kv get where")).rows[0]?.value, "dc2");
  equal((await run(here, "kv get where")).rows[0]?.value, "dc1");
  equal((await run(there, "kv put only-there x")).rows[0]?.created, true);
  equal([await agentAt(far.port).value("only-there"), await agentAt(near.port).value("only-there")], ["x", undefined]);
  await run(there, "kv delete only-there");
  equal(
    (await run(there, "catalog nodes")).rows.map(({ node }) => node),
    ["dc2"],
  );
  equal((await run(there, "catalog datacenters")).rows.map(({ datacenter }) => datacenter).toSorted(), ["dc1", "dc2"]);
  const { overview } = await impl.monitoring.panel(there, { panel: "overview" }, context());
  const ids = overview.metrics.map(({ id }: Loose) => id);
  // The usage is told of the agent's own datacenter alone, so its two figures are left out.
  equal([ids.includes("leader"), ids.includes("nodes")], [true, false]);
  equal((await impl.health(there, context())).description, `Consul ${version}`);
  await close(there);
  await close(here);
  equal(await refusal(open(near.port, { database: "dc3" })), "This agent knows no datacenter dc3.");
});

await check("without a majority reads work with -stale, and a write is told", async () => {
  await agentAt(first.port).put([["kept", "1"]]);
  await pause(500);
  const before = await open(first.port);
  docker("stop", "--time", "1", ...others.map(({ container }) => container));
  const end = Date.now() + 40_000;
  // oxlint-disable-next-line no-await-in-loop -- asked again only while a leader is told.
  while ((await agentAt(first.port).json("GET", "/v1/status/leader")) !== "" && Date.now() < end) await pause(200);
  const handle = await open(first.port);
  equal((await run(handle, "kv get -stale kept")).rows[0]?.value, "1");
  equal((await run(handle, "kv get -recurse -stale")).rows.length, 1);
  equal((await run(before, "catalog services -stale")).rows, [{ service: "consul", tags: [] }]);
  equal(await refusal(run(handle, "kv get kept")), "The datacenter has no leader now. Reads work with -stale.");
  const write = await refusal(run(handle, "kv put lost 1"));
  equal(write.startsWith("The datacenter has no leader now."), true);
  equal(write.includes("may have been carried out"), true);
  equal(await refusal(impl.health(handle, context())), NO_LEADER);
  const { cautions } = await impl.testConnection.check(handle, context());
  equal(cautions[0], { id: "no-leader", text: NO_LEADER });
  const started = performance.now();
  const { overview } = await impl.monitoring.panel(handle, { panel: "overview" }, context());
  equal(overview.metrics[0].value, "none");
  equal(performance.now() - started < 3_000, true);
  docker("start", ...others.map(({ container }) => container));
  const back = async (): Promise<string> => {
    const told = await refusal(run(handle, "kv get kept"));
    if (told === "answered" || Date.now() > end + 60_000) return told;
    await pause(200);
    return back();
  };
  equal(await back(), "answered");
  equal((await run(handle, "kv put again 1")).rows[0]?.created, true);
  await run(handle, "kv delete again");
  await close(before);
  await close(handle);
  equal(unhandled.map(String), []);
});
finish();
