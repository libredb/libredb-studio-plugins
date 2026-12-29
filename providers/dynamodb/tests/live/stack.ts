/**
 * The live check's two servers: DynamoDB Local and ScyllaDB's Alternator, each the image the manifest names by its
 * digest, in a container of this check's own name with a port that Docker chooses on this machine alone. They run one
 * after the other, and `stopServers` removes both, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import manifest from "../../libredb-provider.json" with { type: "json" };
import type { SigV4Credentials } from "@libredb/provider-sdk/net";

export type ServerName = "local" | "scylla";

export interface Server {
  readonly name: ServerName;
  readonly port: number;
  /** An administrator's keys. */
  readonly keys: SigV4Credentials;
}

const PRODUCTS: Readonly<Record<ServerName, string>> = { local: "DynamoDB Local", scylla: "ScyllaDB Alternator" };

/** The version of a server and its image, as the manifest states them. */
export function tested(name: ServerName): { readonly version: string; readonly image: string } {
  const row = manifest.compatibility.find(({ product }) => product === PRODUCTS[name])?.tested[0];
  if (row === undefined) throw new Error(`the manifest names no tested image of ${PRODUCTS[name]}`);
  return { version: row.version, image: `${row.image.repository}@${row.image.digest}` };
}

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_DYNAMODB_PREFIX ?? "libredb-dynamodb-live";
const START_TIMEOUT_MS = 180_000;
const container = (name: ServerName): string => `${PREFIX}-${name}`;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });

export function stopServers(): void {
  for (const name of ["local", "scylla"] as const) {
    try {
      execFileSync("docker", ["rm", "--force", "--volumes", container(name)], { stdio: "ignore" });
    } catch {
      // Removing what is not there is what a first start and a second stop do.
    }
  }
}

async function until(what: string, ready: () => Promise<boolean> | boolean): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    if (await ready()) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${what} was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
}

const ARGUMENTS: Readonly<Record<ServerName, readonly string[]>> = {
  local: ["-jar", "DynamoDBLocal.jar", "-inMemory", "-sharedDb", "-disableTelemetry"],
  scylla: [
    ...["--smp", "1", "--reserve-memory", "500M", "--overprovisioned", "1"],
    ...["--alternator-port", "8000", "--alternator-write-isolation", "always"],
    ...["--authenticator", "PasswordAuthenticator", "--authorizer", "CassandraAuthorizer"],
    ...["--alternator-enforce-authorization", "1"],
  ],
};
const LIMITS: Readonly<Record<ServerName, readonly string[]>> = {
  local: ["--cpus", "1", "--memory", "1g"],
  scylla: ["--cpus", "2", "--memory", "2g"],
};

/** Runs CQL through ScyllaDB's maintenance socket, which asks for no password. */
export function cql(statement: string): string {
  return docker("exec", container("scylla"), "cqlsh", "/var/lib/scylla/cql.m", "-e", statement);
}

/** Makes a role that may sign in, and answers its keys: the role's name, and the hash ScyllaDB stores of its password. */
export function makeRole(role: string, options = ""): SigV4Credentials {
  cql(`CREATE ROLE ${role} WITH PASSWORD = 'fixture-${role}' AND LOGIN = true${options}`);
  const secretAccessKey = /\$6\$\S+/.exec(cql(`SELECT salted_hash FROM system.roles WHERE role = '${role}'`))?.[0];
  if (secretAccessKey === undefined) throw new Error(`the role ${role} has no secret`);
  return { accessKeyId: role, secretAccessKey };
}

export async function startServer(name: ServerName): Promise<Server> {
  stopServers();
  const { image } = tested(name);
  const run = ["run", "--detach", "--name", container(name), "-p", "127.0.0.1::8000"];
  docker(...run, ...LIMITS[name], image, ...ARGUMENTS[name]);
  const port = Number(/:(\d+)\s/.exec(docker("port", container(name), "8000/tcp"))?.[1]);
  await until(name, () =>
    // Any answer is one of a server that is up; whether it is signed is not asked here.
    fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) }).then(
      () => true,
      () => false,
    ),
  );
  if (name === "local") return { name, port, keys: { accessKeyId: "fixturekey", secretAccessKey: "fixture-secret" } };
  await until("ScyllaDB's CQL", () => {
    try {
      cql("SELECT role FROM system.roles");
      return true;
    } catch {
      return false;
    }
  });
  return { name, port, keys: makeRole("admin", " AND SUPERUSER = true") };
}
