/**
 * The live script's part on Google Cloud as its own test runs it: the same run and the same checks, on the scripted
 * server at the port it is given. The live script itself has no way to be pointed at another server.
 */
import { LiveRun } from "../live/live-run";
import { LEFT } from "../live/made";

const [port, ms, key] = process.argv.slice(2);
const live = new LiveRun();
process.exitCode = await live.run(() =>
  live.check({
    runtime: "node",
    file: "service-checks.ts",
    facts: {
      connection: {
        project: "live-project",
        instance: "live-instance",
        authMethod: "emulator",
        host: "127.0.0.1",
        port,
      },
      databases: { spanner: "shop", spannerpg: "shoppg" },
      key,
    },
    ms: Number(ms),
    cleans: { ms: 20_000, left: LEFT },
  }),
);
