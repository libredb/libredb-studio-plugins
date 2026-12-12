/**
 * The load probe's own rules (scripts/lib/probe-native-addons.mjs, `node scripts/lib/probe-native-addons.mjs
 * <providers directory> [--native-target <os>-<cpu>[-<libc>] ...]`), each on a planted providers directory under the
 * system's temporary directory: a manifest it cannot read (missing, not JSON, a declared path out of the package, a
 * library list that is no list), a providers directory that does not exist, an addon of another platform reported
 * present and never loaded, a directory declaring no native file answering 0, and every command line that is not the
 * usage. The loading of a real addon on the running platform is packaging-native-addons.test.ts's, over the packages'
 * own builds.
 *
 * Ported from libredb-studio's tests/unit/scripts/probe-native-addons.test.ts at 5422b92b1. The probe runs as `node` on
 * PATH, as its callers run it; its standard output is split on CRLF or LF, since Windows ends a child's lines with
 * CRLF. No addon is loaded in this process.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hostTarget } from "../../lib/probe-native-addons.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const PROBE = path.join(REPOSITORY_ROOT, "scripts", "lib", "probe-native-addons.mjs");
const PREFIX = "probe-native-addons";
const MANIFEST_FILE_NAME = "libredb-provider.json";
const USAGE =
  "Usage: node scripts/lib/probe-native-addons.mjs <providers directory> [--native-target <os>-<cpu>[-<libc>] ...]";
/** The bound of one probe run, which loads no addon here. */
const PROBE_TIMEOUT_MS = 60_000;

const scratch = mkdtempSync(path.join(tmpdir(), "probe-native-addons-"));
let counter = 0;
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A target that is never the running platform's: no CI runner or developer machine is an AIX on ppc64. */
const FOREIGN = { os: "aix", cpu: "ppc64" } as const;

/** A planted package of a providers directory: its name, its declared targets and the text of each file it holds. */
interface PlantedPackage {
  readonly name: string;
  readonly targets?: readonly Record<string, unknown>[];
  readonly files: Readonly<Record<string, string>>;
}

/** A new providers directory holding `packages`, each at `<name>/1.0.0/` beside a lock file the probe does not read. */
function providers(packages: readonly PlantedPackage[]): string {
  counter += 1;
  const directory = path.join(scratch, `providers-${counter}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "providers.lock.json"), "{}\n");
  for (const pkg of packages) {
    const at = path.join(directory, ...pkg.name.split("/"), "1.0.0");
    mkdirSync(at, { recursive: true });
    const runtime =
      pkg.targets === undefined
        ? { entry: "dist/index.mjs" }
        : { entry: "dist/index.mjs", native: [{ package: "planted-native", version: "1.0.0", targets: pkg.targets }] };
    writeFileSync(path.join(at, MANIFEST_FILE_NAME), `${JSON.stringify({ engines: [{ id: "planted" }], runtime })}\n`);
    for (const [file, text] of Object.entries(pkg.files)) {
      mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
      writeFileSync(path.join(at, file), text);
    }
  }
  return directory;
}

/** The probe's exit code and its standard output and error lines, run by `node` on PATH over `argv`. */
function probe(argv: readonly string[]): { status: number | null; output: string[]; errors: string[] } {
  const run = spawnSync("node", [PROBE, ...argv], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
  if (run.error !== undefined) throw run.error;
  const lines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line !== "");
  return { status: run.status, output: lines(run.stdout), errors: lines(run.stderr) };
}

describe("the load probe", () => {
  test("an addon of another platform is reported present and not loaded", () => {
    const directory = providers([
      {
        name: "@planted/provider-foreign",
        targets: [{ ...FOREIGN, file: "dist/native/aix.node", libraries: ["dist/native/libaix.so"] }],
        files: { "dist/native/aix.node": "would not load here\n", "dist/native/libaix.so": "library\n" },
      },
    ]);
    expect(probe([directory, "--native-target", "aix-ppc64"])).toEqual({
      status: 0,
      output: [
        "present @planted/provider-foreign 1.0.0 dist/native/aix.node",
        "present @planted/provider-foreign 1.0.0 dist/native/libaix.so",
      ],
      errors: [],
    });
  });

  test("a directory with no manifest that declares a native file answers 0", () => {
    const empty = providers([]);
    const plain = providers([{ name: "@planted/provider-plain", files: { "dist/index.mjs": "export default {};\n" } }]);
    for (const argv of [[empty], [plain], [plain, "--native-target", hostTarget(), "--native-target", "aix-ppc64"]]) {
      expect([argv, probe(argv)]).toEqual([argv, { status: 0, output: [], errors: [] }]);
    }
  });

  test("a package whose manifest the probe cannot read is named, and so is a providers directory that does not exist", () => {
    const directory = providers([{ name: "@planted/provider-unread", files: {} }]);
    const at = path.join(directory, "@planted", "provider-unread", "1.0.0");
    const unread =
      "its manifest's runtime.native is not a list of packages whose targets each state a string os and cpu, a package-relative file and, where they state libraries, a list of package-relative libraries";
    const cases: [string | null, string][] = [
      [null, `its ${MANIFEST_FILE_NAME} is missing`],
      ["{", `its ${MANIFEST_FILE_NAME} is not JSON`],
      [
        JSON.stringify({ runtime: { native: [{ targets: [{ os: "linux", cpu: "x64", file: "../outside.node" }] }] } }),
        unread,
      ],
      [
        JSON.stringify({
          runtime: { native: [{ targets: [{ os: "linux", cpu: "x64", file: "a.node", libraries: "b" }] }] },
        }),
        unread,
      ],
    ];
    for (const [text, why] of cases) {
      rmSync(path.join(at, MANIFEST_FILE_NAME), { force: true });
      if (text !== null) writeFileSync(path.join(at, MANIFEST_FILE_NAME), text);
      expect([text, probe([directory])]).toEqual([
        text,
        { status: 1, output: [], errors: [`${PREFIX}: @planted/provider-unread 1.0.0: ${why}`] },
      ]);
    }
    const notADirectory = path.join(scratch, "not-a-directory");
    expect(probe([notADirectory])).toEqual({
      status: 1,
      output: [],
      errors: [`${PREFIX}: ${notADirectory}: the providers directory does not exist or is not a directory`],
    });
  });

  test("every command line that is not the usage exits 2 with the usage", () => {
    const directory = providers([]);
    for (const argv of [
      [],
      ["--native-target", "linux-x64"],
      [directory, "extra"],
      [directory, "--native-target"],
      [directory, "--native-target", "linux-x64-gnu"],
      [directory, "--native-target", "plan9-x64"],
      [directory, "--native-target", "linux-sparc"],
      [directory, "--native-target", "linux-x64-glibc-extra"],
      [directory, "--native-target", "linux-x64", "--native-target", "linux-x64"],
      [directory, "--no-native-files"],
    ]) {
      expect([argv, probe(argv)]).toEqual([argv, { status: 2, output: [], errors: [USAGE] }]);
    }
    // The usage itself, two targets of the vocabulary, is no usage error.
    expect(probe([directory, "--native-target", "win32-x64", "--native-target", "linux-arm64-musl"]).status).toBe(0);
  });
});
