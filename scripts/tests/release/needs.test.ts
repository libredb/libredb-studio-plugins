/**
 * What a provider version needs of the Studio that installs it (scripts/release/needs.ts): the file `needs.json` with
 * its strict reader, and how the release works a need out from the released SDKs, over planted SDKs, packages and
 * sources, and over the repository's own SDK.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  manifestNeeds,
  NEEDS_BASELINE,
  type Needs,
  needsText,
  nextNeeds,
  readNeeds,
  type UnpackedSdk,
} from "../../release/needs";

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "needs-"));
  temporaries.push(directory);
  return directory;
}

/** Writes `files`, by their path under `root`. */
function plant(root: string, files: Readonly<Record<string, string>>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
}

const REDIS = "@libredb/provider-redis";
const MYSQL = "@libredb/provider-mysql";

const NEEDS: Needs = {
  studio: [
    { version: "2.9.0", sdk: "0.21.0" },
    { version: "2.10.0", sdk: NEEDS_BASELINE },
    { version: "2.11.0", sdk: "0.24.0" },
  ],
  packages: { [REDIS]: { "0.2.0": { sdk: "0.24.0" }, "0.10.0": { sdk: "0.25.1" } } },
};

/** The document `needsText` writes of `NEEDS`, for a case to change. */
const DOCUMENT = { schema: "libredb.provider-needs/1", baseline: "0.23.0", studio: NEEDS.studio, packages: {} };

describe("the file", () => {
  test("is written in one order and read back alike", () => {
    const text = needsText({
      studio: NEEDS.studio,
      packages: {
        [REDIS]: { "0.10.0": { sdk: "0.25.1" }, "0.2.0": { sdk: "0.24.0" } },
        [MYSQL]: NEEDS.packages[REDIS]!,
      },
    });

    expect(text).toBe(
      `${JSON.stringify(
        {
          schema: "libredb.provider-needs/1",
          baseline: "0.23.0",
          studio: NEEDS.studio,
          packages: { [MYSQL]: NEEDS.packages[REDIS], [REDIS]: NEEDS.packages[REDIS] },
        },
        null,
        2,
      )}\n`,
    );
    expect(Object.keys(JSON.parse(text).packages)).toEqual([MYSQL, REDIS]);
    expect(Object.keys(JSON.parse(text).packages[REDIS])).toEqual(["0.2.0", "0.10.0"]);
    expect(needsText(readNeeds(text, "planted"))).toBe(text);
  });

  test("every value outside its form is refused, naming the source, the pointer and the problem", () => {
    const row = (value: unknown, version = "0.2.0") => ({ ...DOCUMENT, packages: { [REDIS]: { [version]: value } } });
    const studio = (...releases: unknown[]) => ({ ...DOCUMENT, studio: releases });
    const at = "/packages/@libredb~1provider-redis";
    const cases: [unknown, string][] = [
      ["{", "the document: not JSON"],
      [{ ...DOCUMENT, extra: 1 }, "/extra: an unknown key"],
      [{ ...DOCUMENT, studio: undefined }, "/studio: a missing key"],
      [{ ...DOCUMENT, schema: "libredb.provider-needs/2" }, "/schema: not the value allowed"],
      [{ ...DOCUMENT, baseline: "0.24.0" }, "/baseline: not the value allowed"],
      [{ ...DOCUMENT, studio: {} }, "/studio: the wrong type"],
      [studio({ version: "2.9.0" }), "/studio/0/sdk: a missing key"],
      [studio({ version: "2.9.0", sdk: "0.21.0", date: "x" }), "/studio/0/date: an unknown key"],
      [studio({ version: "2.9.0", sdk: "^0.21.0" }), "/studio/0/sdk: not of its pattern"],
      [studio({ version: "2.9", sdk: "0.21.0" }), "/studio/0/version: not of its pattern"],
      [
        studio({ version: "2.10.0", sdk: "0.23.0" }, { version: "2.9.0", sdk: "0.21.0" }),
        "/studio/1/version: out of order",
      ],
      [
        studio({ version: "2.9.0", sdk: "0.21.0" }, { version: "2.9.0", sdk: "0.21.0" }),
        "/studio/1/version: out of order",
      ],
      [
        { ...DOCUMENT, packages: { "@libredb/provider-sdk": {} } },
        "/packages/@libredb~1provider-sdk: outside the scope",
      ],
      [row({ sdk: "0.24.0" }, "^0.2.0"), `${at}/^0.2.0: not of its pattern`],
      [row({ sdk: "0.24.0", nativeOptional: true }), `${at}/0.2.0/nativeOptional: an unknown key`],
      [row({ sdk: ">=0.24.0" }), `${at}/0.2.0/sdk: not of its pattern`],
      [row({ sdk: "0.23.0" }), `${at}/0.2.0/sdk: out of range`],
      [row({ sdk: "0.9.0" }), `${at}/0.2.0/sdk: out of range`],
    ];
    for (const [document, problem] of cases) {
      const text = typeof document === "string" ? document : JSON.stringify(document);
      expect(() => readNeeds(text, "planted")).toThrow(`planted: ${problem}`);
    }
  });

  test("the next file keeps every published row, adds one for a version above the baseline only, and takes npm's releases", () => {
    const studio = [...NEEDS.studio, { version: "2.12.0", sdk: "0.25.1" }];
    const next = nextNeeds({
      published: NEEDS,
      studio,
      added: [
        { name: MYSQL, version: "0.6.0", sdk: "0.24.0" },
        { name: REDIS, version: "0.11.0", sdk: NEEDS_BASELINE },
      ],
    });

    expect(next).toEqual({ studio, packages: { ...NEEDS.packages, [MYSQL]: { "0.6.0": { sdk: "0.24.0" } } } });
    expect(nextNeeds({ published: null, studio, added: [] })).toEqual({ studio, packages: {} });
  });
});

/**
 * An unpacked SDK whose manifest entry is `validator`, the source of a module, and whose types are `types`, the source
 * of its calls entry's declarations.
 */
function plantedSdk(version: string, validator: string, types = "export {};"): UnpackedSdk {
  const directory = temporary();
  const exports = {
    "./manifest": { types: "./dist/manifest/index.d.ts", default: "./dist/manifest/index.js" },
    "./manifest.schema.json": "./dist/manifest/manifest.schema.json",
    "./calls": { types: "./dist/calls/index.d.ts", default: "./dist/calls/index.js" },
  };
  plant(directory, {
    "package.json": JSON.stringify({ name: "@libredb/provider-sdk", version, type: "module", exports }),
    "dist/manifest/index.js": validator,
    "dist/manifest/manifest.schema.json": JSON.stringify({ allowed: version }),
    "dist/calls/index.d.ts": types,
  });
  return { version, directory };
}

/** A validator that admits the manifests whose `members` are all of `members`, when it is given its own schema. */
function admitting(version: string, members: readonly string[]): string {
  return [
    "export function compileManifestValidator(schema) {",
    `  if (JSON.parse(Buffer.from(schema).toString("utf8")).allowed !== ${JSON.stringify(version)}) throw new Error("x");`,
    `  const known = ${JSON.stringify(members)};`,
    "  return { validate: (manifest) => ({ admitted: manifest.members.every((member) => known.includes(member)) }) };",
    "}",
  ].join("\n");
}

describe("what a manifest needs", () => {
  const sdks = (): UnpackedSdk[] => [
    plantedSdk("0.23.0", admitting("0.23.0", ["a"])),
    plantedSdk("0.24.0", admitting("0.24.0", ["a", "b"])),
    plantedSdk("0.25.0", admitting("0.25.0", ["a", "b", "c"])),
  ];
  const version = (name: string, members: readonly string[]) => ({ name, version: "1.0.0", manifest: { members } });

  test("is the oldest SDK whose own validator, over its own schema, admits it", () => {
    expect(manifestNeeds(sdks(), [version(REDIS, ["a", "b"]), version(MYSQL, ["a"]), version(REDIS, ["c"])])).toEqual([
      "0.24.0",
      "0.23.0",
      "0.25.0",
    ]);
  });

  test("a manifest no SDK admits is refused by name", () => {
    expect(() => manifestNeeds(sdks(), [version(MYSQL, ["a"]), version(REDIS, ["d"])])).toThrow(
      `the manifest of ${REDIS}@1.0.0 is admitted by no SDK of 0.23.0, 0.24.0, 0.25.0`,
    );
  });

  test("a validator that fails, or answers something else than a yes or a no for each, is refused by its SDK", () => {
    const one = [version(REDIS, ["a"])];
    expect(() => manifestNeeds([plantedSdk("0.23.0", 'throw new Error("broken");')], one)).toThrow(
      /^the validator of the SDK 0\.23\.0 failed \(exit 1\): [^]*broken/,
    );
    const silent = "export const compileManifestValidator = () => ({ validate: () => ({}) });";
    expect(() => manifestNeeds([plantedSdk("0.23.0", silent)], one)).toThrow(
      'the validator of the SDK 0.23.0 answered "[null]" for 1 manifests',
    );
  });

  test("a released SDK's code sees no variable of the release's environment but PATH", () => {
    const seen = path.join(temporary(), "env.json");
    const spy = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));\n`;
    const names = ["NODE_AUTH_TOKEN", "GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    for (const name of names) process.env[name] = `planted-${name}`;
    try {
      manifestNeeds([plantedSdk("0.23.0", spy + admitting("0.23.0", ["a"]))], [version(REDIS, ["a"])]);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(Object.keys(JSON.parse(readFileSync(seen, "utf8")))).toEqual(["PATH"]);
  });
});
