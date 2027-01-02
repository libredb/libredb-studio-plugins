/**
 * What a manifest says of its native files, run: each package whose manifest declares `runtime.native` is built and
 * every engine of it is opened with the files the build wrote, without them, and without them while each variable its
 * `neededWith` names is set.
 *
 * `neededWith` is a promise a host acts on: it runs the package without its native files while the variable is unset or
 * empty, and leaves it out while the variable is set (sdk/CONTRACT.md, section 3). The validator holds the variable to
 * one the manifest declares and cannot know whether the promise is true, so this guard opens the built package. One
 * that states the member and needs its files fails here, and so does one that works without them and does not say so.
 *
 * An open gets through when the driver sent something to the server, which here is a socket that reads the first bytes
 * and hangs up, or when a database in memory was opened. `CONNECTIONS` states which for each package; a package with
 * native files and no row there fails, so a new one is not missed. Each open is a Node.js process of its own, bounded
 * in memory and in time, and its server listens on 127.0.0.1 alone and ends with it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderManifest } from "@libredb/provider-sdk/manifest";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

/** The bound of one package's build, far above the half second each took on 2026-12-12. */
const BUILD_TIMEOUT_MS = 120_000;
/** The bound of one open, which took under 0.3 seconds on 2027-01-02. */
const OPEN_TIMEOUT_MS = 60_000;

/** What opens a package far enough that its driver needs its native file. */
interface Connection {
  readonly fields: Readonly<Record<string, unknown>>;
  /** Set for an engine that opens a file in place of a server: the file the host admitted. */
  readonly admittedFile?: string;
}

/** The connection each package with native files is opened with, by its directory under providers/. */
const CONNECTIONS: Readonly<Record<string, Connection>> = {
  db2: { fields: { database: "PROBE", user: "probe", password: randomUUID(), allowInsecureAuth: true } },
  duckdb: { fields: { database: ":memory:" }, admittedFile: ":memory:" },
  oracle: { fields: { serviceName: "PROBE", user: "probe", password: randomUUID() } },
};

/** What one open did: whether it got through, and what it was refused with. */
interface Opened {
  readonly through: boolean;
  readonly said: string;
}

/** The open of one engine, its deadline before the process's own bound, so a hang is told from a crash. */
const PROGRAM = `
import { createServer } from "node:net";
const { entry, engine, set, connection: { fields, admittedFile } } = JSON.parse(process.argv[1]);
let bytes = 0;
const server = createServer((socket) => {
  socket.on("data", (data) => { bytes += data.length; socket.destroy(); });
  socket.on("error", () => {});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { default: { impl } } = await import(entry);
const bound = ${OPEN_TIMEOUT_MS / 2};
let said = "opened";
try {
  await impl.open({
    deadline: Date.now() + bound, signal: AbortSignal.timeout(bound), env: { get: (name) => set[name] },
    engine, connectionId: "probe",
    ...(admittedFile === undefined
      ? { connection: { host: "127.0.0.1", port: server.address().port, ...fields } }
      : { connection: fields, admittedFile }),
    egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
    policy: {
      readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false,
      literalSeedFile: false,
    },
  });
} catch (error) {
  said = error.message;
}
process.stdout.write(JSON.stringify({ through: admittedFile === undefined ? bytes > 0 : said === "opened", said }));
process.exit(0);
`;

/** Opens `engine` of the package built at `directory` in a process of its own, with the variables of `set`. */
function open(
  directory: string,
  manifest: ProviderManifest,
  engine: string,
  connection: Connection,
  set: Readonly<Record<string, string>> = {},
): Opened {
  const entry = pathToFileURL(path.join(directory, manifest.runtime.entry)).href;
  const asked = JSON.stringify({ entry, engine, set, connection });
  const run = spawnSync("node", ["--max-old-space-size=256", "--input-type=module", "-e", PROGRAM, asked], {
    cwd: directory,
    encoding: "utf8",
    timeout: OPEN_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (run.status !== 0) {
    throw new Error(
      `the open of ${engine} ended with ${run.error?.message ?? run.signal ?? run.status}: ${run.stderr}`,
    );
  }
  return JSON.parse(run.stdout) as Opened;
}

/** A package as built, and a copy of it without the files its `runtime.native` names. */
interface Built {
  readonly whole: string;
  readonly bare: string;
}

/** Everything `manifest` says of its native files that the package built at `built` does not do. */
function findings(built: Built, manifest: ProviderManifest, connection: Connection): string[] {
  const variables = (manifest.runtime.native ?? []).map(({ neededWith }) => neededWith);
  const stated = variables.filter((variable) => variable !== undefined);
  const worksWithout = stated.length === variables.length;
  return manifest.engines.flatMap(({ id }) => {
    const found: string[] = [];
    const whole = open(built.whole, manifest, id, connection);
    if (!whole.through) found.push(`${id} does not open with its native files: ${whole.said}`);
    const bare = open(built.bare, manifest, id, connection);
    if (worksWithout && !bare.through) {
      found.push(`${id} states neededWith and does not open without its native files: ${bare.said}`);
    }
    if (!worksWithout && bare.through) {
      found.push(`${id} opens without its native files, and not every entry of runtime.native states neededWith`);
    }
    for (const variable of worksWithout ? stated : []) {
      const empty = open(built.bare, manifest, id, connection, { [variable]: "" });
      if (empty.through !== bare.through) {
        found.push(`${id} reads an empty ${variable} otherwise than one that is not set: ${empty.said}`);
      }
      const set = open(built.bare, manifest, id, connection, { [variable]: built.bare });
      if (set.through) found.push(`${id} opens without its native files while ${variable} is set`);
      else if (!set.said.includes(variable)) found.push(`${id} does not name ${variable} in its refusal: ${set.said}`);
    }
    return found;
  });
}

/** Every provider package whose manifest declares `runtime.native`, by its directory under providers/. */
const MANIFESTS = new Map(
  (providerPackageDirectories(REPOSITORY_ROOT) as string[]).flatMap((directory) => {
    const text = readFileSync(path.join(REPOSITORY_ROOT, directory, "libredb-provider.json"), "utf8");
    const manifest = JSON.parse(text) as ProviderManifest;
    return manifest.runtime.native === undefined ? [] : [[path.posix.basename(directory), manifest] as const];
  }),
);

/** The manifest of the package `name`, with the variable its native files are needed with replaced by `variable`. */
function stating(name: string, variable: string | undefined): ProviderManifest {
  const manifest = structuredClone(MANIFESTS.get(name)) as ProviderManifest;
  const native = manifest.runtime.native?.map(({ neededWith: _, ...entry }) =>
    variable === undefined ? entry : { ...entry, neededWith: variable },
  );
  return { ...manifest, runtime: { ...manifest.runtime, native } };
}

const built = new Map<string, Built>();
let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "native-statements-"));
  for (const [name, manifest] of MANIFESTS) {
    const [whole, bare] = [path.join(scratch, name, "whole"), path.join(scratch, name, "bare")];
    mkdirSync(whole, { recursive: true });
    const build = spawnSync("node", ["build.mjs", "--outdir", whole], {
      cwd: path.join(REPOSITORY_ROOT, "providers", name),
      encoding: "utf8",
      timeout: BUILD_TIMEOUT_MS,
    });
    if (build.status !== 0) throw new Error(`the build of ${name} failed: ${build.error?.message ?? build.stderr}`);
    cpSync(whole, bare, { recursive: true });
    for (const { file, libraries = [] } of (manifest.runtime.native ?? []).flatMap(({ targets }) => targets)) {
      for (const native of [file, ...libraries]) rmSync(path.join(bare, native), { force: true });
    }
    built.set(name, { whole, bare });
  }
}, MANIFESTS.size * BUILD_TIMEOUT_MS);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("what a manifest says of its native files", () => {
  test("CONNECTIONS states how each package that declares runtime.native is opened, and no other", () => {
    expect(Object.keys(CONNECTIONS).sort()).toEqual([...MANIFESTS.keys()].sort());
  });

  test.each([...MANIFESTS.keys()])(
    "%s opens without its native files exactly where its manifest states neededWith",
    (name) => {
      const manifest = MANIFESTS.get(name) as ProviderManifest;
      expect(findings(built.get(name) as Built, manifest, CONNECTIONS[name] as Connection)).toEqual([]);
    },
    5 * OPEN_TIMEOUT_MS,
  );

  test(
    "a package that needs its files and states the member is found, and so is one that works without them and does not",
    () => {
      const db2 = findings(built.get("db2") as Built, stating("db2", "DB2_PLANTED"), CONNECTIONS.db2 as Connection);
      expect(db2).toHaveLength(2);
      expect(db2[0]).toStartWith("db2 states neededWith and does not open without its native files: ");
      expect(db2[1]).toStartWith("db2 does not name DB2_PLANTED in its refusal: ");

      const silent = findings(
        built.get("oracle") as Built,
        stating("oracle", undefined),
        CONNECTIONS.oracle as Connection,
      );
      expect(silent).toEqual([
        "oracle opens without its native files, and not every entry of runtime.native states neededWith",
      ]);
    },
    7 * OPEN_TIMEOUT_MS,
  );
});
