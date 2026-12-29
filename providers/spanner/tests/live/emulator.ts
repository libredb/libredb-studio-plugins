/**
 * The live check's server: Google's emulator, the image the manifest names by its digest, in a container of this
 * check's own name, with ports Docker chooses on this machine alone and no resolver, so nothing in it reaches a name
 * outside. The instance and the two databases are made here over the emulator's REST port; the package makes neither.
 */
import { execFileSync } from "node:child_process";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { GOOGLESQL, POSTGRESQL } from "./schema";

/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_SPANNER_CONTAINER ?? "libredb-spanner-live";
const START_TIMEOUT_MS = 60_000;
export const PROJECT = "live-project";
export const INSTANCE = "live-instance";
export const DATABASES = Object.freeze({ spanner: "shop", spannerpg: "shoppg" });

export function stopEmulator(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", CONTAINER], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
}

const portOf = (inside: number): number => {
  const mapped = execFileSync("docker", ["port", CONTAINER, `${inside}/tcp`], { encoding: "utf8" });
  return Number(/^127\.0\.0\.1:(\d+)\s/.exec(mapped)?.[1]);
};

/** Starts the emulator, makes the two databases and answers its two ports. */
export async function startEmulator(): Promise<{ readonly grpc: number; readonly rest: number }> {
  stopEmulator();
  const row = manifest.compatibility[0]?.tested[0];
  if (row?.image.repository !== "gcr.io/cloud-spanner-emulator/emulator") {
    throw new Error("the manifest names no image of the emulator");
  }
  const image = `${row.image.repository}@${row.image.digest}`;
  const limits = ["--cpus", "1", "--memory", "1g", "--memory-swap", "1g", "--read-only", "--tmpfs", "/tmp"];
  const bounds = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--dns", "127.0.0.1"];
  const ports = ["-p", "127.0.0.1::9010", "-p", "127.0.0.1::9020"];
  execFileSync("docker", ["run", "--detach", "--name", CONTAINER, ...limits, ...bounds, ...ports, image], {
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${portOf(9020)}/v1`;
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const isUp = await fetch(`${base}/projects/${PROJECT}/instanceConfigs`, {
      signal: AbortSignal.timeout(2_000),
    }).then(
      ({ ok }) => ok,
      () => false,
    );
    if (isUp) break;
    if (Date.now() > end) throw new Error(`The emulator was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await Bun.sleep(200);
  }
  await fill(base);
  return { grpc: portOf(9010), rest: portOf(9020) };
}

async function ask(base: string, path: string, method = "GET", body?: object): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`The fixture's ${method} answered ${response.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

/** Waits for a long-running operation of the fixture. */
async function done(base: string, operation: Record<string, unknown>): Promise<void> {
  let state = operation;
  while (state.done !== true) {
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    await Bun.sleep(50);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    state = await ask(base, String(operation.name));
  }
  if (state.error !== undefined) throw new Error(`The fixture's schema failed: ${JSON.stringify(state.error)}`);
}

async function fill(base: string): Promise<void> {
  const project = `projects/${PROJECT}`;
  const instance = { config: `${project}/instanceConfigs/emulator-config`, displayName: "live", nodeCount: 1 };
  await done(base, await ask(base, `${project}/instances`, "POST", { instanceId: INSTANCE, instance }));
  const databases = `${project}/instances/${INSTANCE}/databases`;
  const make = async (id: string, createStatement: string, dialect: string, statements: readonly string[]) => {
    await done(base, await ask(base, databases, "POST", { createStatement, databaseDialect: dialect }));
    await done(base, await ask(base, `${databases}/${id}/ddl`, "PATCH", { statements }));
  };
  const { spanner, spannerpg } = DATABASES;
  await make(spanner, `CREATE DATABASE \`${spanner}\``, "GOOGLE_STANDARD_SQL", GOOGLESQL);
  await make(spannerpg, `CREATE DATABASE "${spannerpg}"`, "POSTGRESQL", POSTGRESQL);
}
