/** The live check against an ensemble of three: what is told while a member serves nobody, and that it goes on behind that. */
import { execFileSync } from "node:child_process";
import { check, close, equal, finish, open, pause, readInput, refusal, relay, run, runtime } from "./harness";
import type { Ensemble } from "./stack";

const { version, members } = readInput<Ensemble>();
const [first, second, third] = members as [Member, Member, Member];
type Member = Ensemble["members"][number];
const docker = (...args: string[]) => execFileSync("docker", args, { stdio: "ignore" });

console.log(`An ensemble of ZooKeeper ${version} under ${runtime}`);
/** Counts what the package dials: the member of the connection alone. */
const way = await relay(first.port, 0);
const handle = await open(way.port);
await run(handle, "create /ensemble 1");

await check("a member reads what was written on the same connection", async () => {
  for (let at = 0; at < 100; at += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    const [set] = (await run(handle, `set /ensemble ${at}`)).rows;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await run(handle, "get /ensemble")).rows[0]?.version, set?.version);
  }
});

await check("one member of three stopped: the others serve", async () => {
  docker("stop", "--time", "1", third.container);
  await pause(3_000);
  equal((await run(handle, "get /ensemble")).rows.length, 1);
});

await check("two stopped: a member without a majority is told as such, and a write is not told as done", async () => {
  docker("stop", "--time", "1", second.container);
  const told = [await refusal(run(handle, "set /ensemble lost"))];
  await pause(4_000);
  told.push(await refusal(run(handle, "get /ensemble")), await refusal(open(way.port)));
  equal(told.includes("answered"), false);
  return told.map((each) => `"${each}"`).join(", ");
});

await check("they come back: the same connection of Studio goes on", async () => {
  docker("start", second.container, third.container);
  const end = Date.now() + 40_000;
  let told = "";
  while (told !== "answered") {
    if (Date.now() > end) throw new Error(told);
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was refused.
    await pause(500);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    told = await refusal(run(handle, "get /ensemble"));
  }
  await run(handle, "delete /ensemble");
});
await close(handle);
way.close();
finish();
