/**
 * What a provider version needs of the Studio that installs it: the file `needs.json` of the provider catalog, which
 * the release builds beside `catalog.json`, so a Studio can tell a version that is too new for it from a broken one.
 *
 *     { "schema": "libredb.provider-needs/1", "baseline": "0.23.0",
 *       "studio": [{ "version": "2.9.0", "sdk": "0.21.0" }],
 *       "packages": { "<name>": { "<version>": { "sdk": "0.24.0" } } } }
 *
 * `baseline` is the SDK of the first Studio that reads this file, so no reader is older, and it is never raised. A
 * version with a row needs the SDK its row names, and a version without one needs no more than the baseline: a row at
 * the baseline or under it is never written. `studio` is every Studio release on npm that states an exact SDK, in
 * order, so a reader can name the release that brings the SDK a row asks for. The release never changes a row it
 * published. A reader ignores a member it does not know, and this writer's own reader refuses one.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { compareVersions, isExactVersion, parse, Reader } from "./catalog";

/** The file's name in the catalog package. */
export const NEEDS_FILE = "needs.json";

/** The SDK of the first Studio that reads `needs.json`. It is never raised: an older row would lose its meaning. */
export const NEEDS_BASELINE = "0.23.0";

const NEEDS_SCHEMA = "libredb.provider-needs/1";

/** How long one SDK's validator may take over every manifest of a release. */
const VALIDATOR_TIMEOUT_MS = 120_000;

/** A Studio release on npm and the provider SDK it holds. */
export interface StudioRelease {
  readonly version: string;
  readonly sdk: string;
}

/** What `needs.json` states beside its schema and its baseline. */
export interface Needs {
  readonly studio: readonly StudioRelease[];
  readonly packages: Readonly<Record<string, Readonly<Record<string, { readonly sdk: string }>>>>;
}

/** The oldest SDK whose host reads a provider version. */
export interface PackageNeed {
  readonly name: string;
  readonly version: string;
  readonly sdk: string;
}

/** The needs in `text`, every member required and no other admitted; `source` names it in a refusal. */
export function readNeeds(text: string, source: string): Needs {
  const reader = new Reader(source);
  const document = reader.closed(parse(text, reader), ["schema", "baseline", "studio", "packages"], "");
  if (document.schema !== NEEDS_SCHEMA) reader.refuse("/schema", "not the value allowed");
  if (document.baseline !== NEEDS_BASELINE) reader.refuse("/baseline", "not the value allowed");
  if (!Array.isArray(document.studio)) reader.refuse("/studio", "the wrong type");
  const studio: StudioRelease[] = [];
  document.studio.forEach((value: unknown, index) => {
    const at = `/studio/${index}`;
    const release = reader.closed(value, ["version", "sdk"], at);
    const version = reader.text(release.version, `${at}/version`, isExactVersion);
    const before = studio.at(-1);
    if (before !== undefined && compareVersions(before.version, version) >= 0) {
      reader.refuse(`${at}/version`, "out of order");
    }
    studio.push({ version, sdk: reader.text(release.sdk, `${at}/sdk`, isExactVersion) });
  });
  const packages = reader.byNameAndVersion(document.packages, "/packages", (value, pointer) => {
    const sdk = reader.text(reader.closed(value, ["sdk"], pointer).sdk, `${pointer}/sdk`, isExactVersion);
    if (compareVersions(sdk, NEEDS_BASELINE) <= 0) reader.refuse(`${pointer}/sdk`, "out of range");
    return { sdk };
  });
  return { studio, packages };
}

/**
 * The file's text as the release publishes it: names in code unit order, each package's versions in semver order,
 * two-space indented, with a final newline. Read back by `readNeeds`, so the release never publishes another form.
 */
export function needsText(needs: Needs): string {
  const packages = Object.fromEntries(
    Object.keys(needs.packages)
      .sort()
      .map((name) => {
        const versions = needs.packages[name] ?? {};
        const sorted = Object.keys(versions).sort(compareVersions);
        return [name, Object.fromEntries(sorted.map((version) => [version, versions[version]]))];
      }),
  );
  const document = { schema: NEEDS_SCHEMA, baseline: NEEDS_BASELINE, studio: needs.studio, packages };
  const text = `${JSON.stringify(document, null, 2)}\n`;
  readNeeds(text, "the needs the release built");
  return text;
}

/**
 * The next needs: every row of the published ones as it stands, a row for each of `added`, the versions the release
 * adds to the catalog, that needs more than the baseline, and the Studio releases npm holds now.
 */
export function nextNeeds(input: {
  published: Needs | null;
  studio: readonly StudioRelease[];
  added: readonly PackageNeed[];
}): Needs {
  const packages: Record<string, Record<string, { sdk: string }>> = {};
  for (const [name, versions] of Object.entries(input.published?.packages ?? {})) packages[name] = { ...versions };
  for (const { name, version, sdk } of input.added) {
    if (compareVersions(sdk, NEEDS_BASELINE) > 0) (packages[name] ??= {})[version] = { sdk };
  }
  return { studio: input.studio, packages };
}

/** A released SDK, unpacked. */
export interface UnpackedSdk {
  readonly version: string;
  /** The directory that holds its package.json. */
  readonly directory: string;
}

/** A provider version the release adds to the catalog, and its manifest. */
export interface AddedVersion {
  readonly name: string;
  readonly version: string;
  readonly manifest: unknown;
}

/** Whether the SDK `sdk` admits each of `manifests`, asked of its own validator in a process of its own. */
function admits(sdk: UnpackedSdk, manifests: readonly unknown[]): boolean[] {
  const finished = spawnSync("node", [path.join(import.meta.dir, "sdk-admits.mjs"), sdk.directory], {
    input: JSON.stringify(manifests),
    encoding: "utf8",
    // The SDK is code from npm, so it gets nothing of the release's environment but where its programs are.
    env: { PATH: process.env.PATH },
    maxBuffer: 16 * 1024 * 1024,
    timeout: VALIDATOR_TIMEOUT_MS,
  });
  if (finished.status !== 0) {
    throw new Error(
      `the validator of the SDK ${sdk.version} failed (${finished.error?.message ?? `exit ${finished.status}`}): ${finished.stderr ?? ""}`,
    );
  }
  const answer: unknown = JSON.parse(finished.stdout);
  if (
    !Array.isArray(answer) ||
    answer.length !== manifests.length ||
    !answer.every((one) => typeof one === "boolean")
  ) {
    throw new Error(
      `the validator of the SDK ${sdk.version} answered ${JSON.stringify(finished.stdout)} for ${manifests.length} manifests`,
    );
  }
  return answer;
}

/**
 * For each of `versions` the oldest of `sdks`, which are in order, whose own validator admits its manifest. Each SDK's
 * validator is asked, because a validator refuses every other schema by its digest. A manifest none admits is refused.
 */
export function manifestNeeds(sdks: readonly UnpackedSdk[], versions: readonly AddedVersion[]): string[] {
  const answers = sdks.map((sdk) =>
    admits(
      sdk,
      versions.map(({ manifest }) => manifest),
    ),
  );
  return versions.map(({ name, version }, index) => {
    const oldest = sdks.find((_, at) => answers[at]?.[index] === true);
    if (oldest === undefined) {
      throw new Error(
        `the manifest of ${name}@${version} is admitted by no SDK of ${sdks.map((sdk) => sdk.version).join(", ")}`,
      );
    }
    return oldest.version;
  });
}
