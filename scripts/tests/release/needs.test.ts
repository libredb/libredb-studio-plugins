/**
 * What a provider version needs of the Studio that installs it (scripts/release/needs.ts): the file `needs.json` with
 * its strict reader, and how the release works a need out from the released SDKs, over planted SDKs, packages and
 * sources, and over the repository's own SDK.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  answerMembers,
  manifestNeeds,
  membersWritten,
  nativeWith,
  NEEDS_BASELINE,
  type Needs,
  needsText,
  newerMembers,
  nextNeeds,
  readNeeds,
  type UnpackedSdk,
  workOutNeeds,
} from "../../release/needs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";
import { tarballOf, tarEntry } from "../helpers/tarball";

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
      [row({ nativeWith: ["A"] }), `${at}/0.2.0/sdk: a missing key`],
      [row({ sdk: "0.24.0", nativeWith: "A" }), `${at}/0.2.0/nativeWith: the wrong type`],
      [row({ sdk: "0.24.0", nativeWith: [] }), `${at}/0.2.0/nativeWith: too few`],
      [row({ sdk: "0.24.0", nativeWith: ["A", 1] }), `${at}/0.2.0/nativeWith/1: the wrong type`],
      [row({ sdk: "0.24.0", nativeWith: ["a"] }), `${at}/0.2.0/nativeWith/0: not of its pattern`],
      [row({ sdk: "0.24.0", nativeWith: ["B", "A"] }), `${at}/0.2.0/nativeWith/1: out of order`],
      [row({ sdk: "0.24.0", nativeWith: ["A", "A"] }), `${at}/0.2.0/nativeWith/1: out of order`],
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

  test("a version that needs its native file only with a variable has the variable in its row, and no published row gains one", () => {
    const added = [{ name: REDIS, version: "0.11.0", sdk: "0.26.0", nativeWith: ["ACME_CLIENT", "ACME_HOME"] }];
    const next = nextNeeds({ published: NEEDS, studio: NEEDS.studio, added });

    expect(next.packages).toEqual({
      [REDIS]: {
        ...NEEDS.packages[REDIS],
        "0.11.0": { sdk: "0.26.0", nativeWith: ["ACME_CLIENT", "ACME_HOME"] },
      },
    });
    const text = needsText(next);
    expect(readNeeds(text, "planted")).toEqual(next);
    expect(needsText(nextNeeds({ published: readNeeds(text, "planted"), studio: NEEDS.studio, added: [] }))).toBe(text);
  });
});

describe("the variables a version needs its native files with", () => {
  const stating = (...variables: readonly (string | undefined)[]) => ({
    runtime: { native: variables.map((neededWith) => ({ package: "acme", neededWith })) },
  });

  test("are those of every native package the manifest declares, sorted and each once", () => {
    expect(nativeWith(stating("ACME_HOME", "ACME_CLIENT", "ACME_HOME"))).toEqual(["ACME_CLIENT", "ACME_HOME"]);
  });

  test("are none where one native package states no variable, or the manifest declares none", () => {
    expect(nativeWith(stating("ACME_HOME", undefined))).toBeUndefined();
    expect(nativeWith({ runtime: { entry: "dist/index.mjs" } })).toBeUndefined();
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

  test("a released SDK's validator is handed PATH and no other variable of the release's environment", () => {
    const directory = temporary();
    const seen = path.join(directory, "env.json");
    const spy = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));\n`;
    const credentials = ["NODE_AUTH_TOKEN", "GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
    const names = [...credentials, "ACTIONS_ID_TOKEN_REQUEST_URL", "PLANTED_BY_THIS_TEST"];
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
    // macOS and Windows give every process some variables of their own: those of a process that is handed PATH alone.
    const alone = path.join(directory, "alone.json");
    const program = `require("node:fs").writeFileSync(${JSON.stringify(alone)}, JSON.stringify(process.env))`;
    expect(spawnSync("node", ["-e", program], { env: { PATH: process.env.PATH } }).status).toBe(0);
    const held = (file: string) => Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort();
    expect(held(seen)).toEqual(held(alone));
    expect(held(seen).map((name) => name.toUpperCase())).toContain("PATH");
  });
});

/** The types a planted SDK's calls entry declares: what a package hands the host, in the first release. */
const FIRST_TYPES = `
export interface ProviderModule { readonly impl: Impl }
export interface Impl { open(host: Host): Promise<Session> }
export interface Host { readonly given: string }
export interface Session {
  readonly rows: readonly Row[];
  readonly state: "busy" | "idle";
  run(text: string): Answer;
}
export interface Row { readonly name: string }
export interface Answer { readonly count: number }
export type FunctionAnswer<Slot extends "plan"> = { readonly plan: Plan }[Slot];
export interface Plan { readonly steps: number }
`;

/** The next release: new members on old types, a new type under a new member, and one under an old member. */
const SECOND_TYPES = FIRST_TYPES.replace("given: string", "given: string; readonly more?: string")
  .replace('"busy" | "idle"', '"busy" | "idle" | "waiting" | "v1.a=b"; readonly sender?: Sender')
  .replace("run(text: string): Answer", "run(text: string): Answer | Part")
  .replace("rows: readonly Row[]", "rows: readonly Line[]")
  .replace("interface Row { readonly name: string", "interface Line { readonly name: string; readonly at?: number")
  .replace("steps: number", "steps: number; readonly cost?: number")
  .concat("export interface Sender { readonly name: string }\nexport interface Part { readonly part: number }\n");

const THIRD_TYPES = SECOND_TYPES.replace(
  "Sender { readonly name: string",
  "Sender { readonly name: string; readonly tags?: 1",
);

describe("the newer members of an answer", () => {
  const sdks = () => [
    plantedSdk("0.23.0", "", FIRST_TYPES),
    plantedSdk("0.24.0", "", SECOND_TYPES),
    plantedSdk("0.25.0", "", THIRD_TYPES),
  ];

  test("are those a package hands the host that an older SDK lacks, each with the SDK that brought it", () => {
    expect(Object.fromEntries(newerMembers(sdks()))).toEqual({
      "Session.state=waiting": "0.24.0",
      "Session.state=v1.a=b": "0.24.0",
      "Session.sender": "0.24.0",
      "Plan.cost": "0.24.0",
      // A new type that a member of the first release leads to is handed over without any newer member.
      "Part.part": "0.24.0",
      // The rows' type has another name now: its old member is no newer one.
      "Line.at": "0.24.0",
      // The sender's name came with the sender, so the sender alone stands for it; its tags came later.
      "Sender.tags": "0.25.0",
    });
  });

  test("no SDK newer than the baseline has none, and types in which no member is found are refused, also those of one SDK alone", () => {
    expect(newerMembers(sdks().slice(0, 1)).size).toBe(0);
    expect(() => newerMembers([plantedSdk("0.23.0", "")])).toThrow(
      "the types of the SDK 0.23.0 export no ProviderModule",
    );
    const empty = "export interface ProviderModule {}\nexport type FunctionAnswer = string;";
    expect(() => newerMembers([plantedSdk("0.23.0", "", empty), plantedSdk("0.24.0", "", empty)])).toThrow(
      "the types of the SDK 0.23.0 name no member a package hands the host",
    );
    expect(() => newerMembers([plantedSdk("0.23.0", ""), plantedSdk("0.24.0", "")])).toThrow(
      "the types of the SDK 0.23.0 export no ProviderModule",
    );
  });
});

/** The helpers of a planted SDK: one writes `sender` itself, one through another, one a word, and one nothing. */
const HELPERS = `
import type { Answer, Session } from "./index";
const named = (name: string) => ({ sender: { name } });
export function withSender(session: Session, name: string): Session { return { ...session, ...named(name) }; }
export function waiting(session: Session): Session { return { ...session, state: "waiting" }; }
export function counted(count: number): Answer { return { count }; }
export function senderOf(session: Session): string | undefined { return session.sender?.name; }
`;

/** A planted repository whose SDK is `THIRD_TYPES` with `HELPERS` at `version`, and whose providers are `sources`. */
function plantedSources(sources: Readonly<Record<string, string>>, version = "0.25.0"): string {
  const root = temporary();
  plant(root, {
    "sdk/package.json": JSON.stringify({
      name: "@libredb/provider-sdk",
      version,
      exports: { "./calls": "./src/calls/index.ts" },
    }),
    "sdk/src/calls/index.ts": `${THIRD_TYPES}export { withSender, waiting, counted, senderOf } from "./helpers";\n`,
    "sdk/src/calls/helpers.ts": HELPERS,
    ...Object.fromEntries(Object.entries(sources).map(([name, text]) => [`providers/${name}/src/index.ts`, text])),
  });
  mkdirSync(path.join(root, "node_modules", "@libredb"), { recursive: true });
  symlinkSync(path.join(root, "sdk"), path.join(root, "node_modules", "@libredb", "provider-sdk"), "junction");
  return root;
}

/** The newer members each of `sources`, one provider package each, is found to write. */
function written(sources: Readonly<Record<string, string>>): Record<string, string[]> {
  const root = plantedSources(sources);
  const directories = Object.keys(sources).map((name) => `providers/${name}`);
  const found = membersWritten(root, directories, ["Session.sender", "Session.state=waiting", "Session.state=v1.a=b"]);
  return Object.fromEntries(
    Object.keys(sources).map((name) => [name, [...(found.get(`providers/${name}`)?.keys() ?? [])].sort()]),
  );
}

const BASE = 'const base = { rows: [], state: "idle" as const, run: () => ({ count: 1 }) };\n';
const IMPORT = `import type { Sender, Session } from "@libredb/provider-sdk/calls";\n${BASE}`;

describe("what an answer needs", () => {
  test("a member a package writes in its own source counts, however it writes it", () => {
    const sources = {
      literal: `${IMPORT}export const s: Session = { ...base, sender: { name: "a" } };`,
      shorthand: `${IMPORT}export const s = (sender: Sender): Session => ({ ...base, sender });`,
      quoted: `${IMPORT}export const s: Session = { ...base, ["sender"]: { name: "a" } };`,
      getter: `${IMPORT}export const s: Session = { ...base, get sender() { return { name: "a" }; } };`,
      spread: `${IMPORT}const part = { sender: { name: "a" } };\nexport const s: Session = { ...base, ...part };`,
      assigned: `${IMPORT}type Open = { -readonly [K in keyof Session]: Session[K] };
        export function s(open: Open): Session { open.sender = { name: "a" }; return open; }`,
      class: `${IMPORT}export class S implements Session {
        readonly rows = []; readonly state = "idle"; readonly sender = { name: "a" }; run() { return { count: 1 }; } }`,
      parameter: `${IMPORT}export class S implements Session {
        readonly rows = []; readonly state = "idle"; constructor(readonly sender: Sender) {} run() { return { count: 1 }; } }`,
    };
    expect(written(sources)).toEqual(
      Object.fromEntries(Object.keys(sources).map((name) => [name, ["Session.sender"]])),
    );
  });

  test("a member written on a type of the package's own counts once that value is handed over as the answer", () => {
    const own = `${IMPORT}interface Mine { rows: []; state: "idle"; run(): { count: number }; sender: Sender }
      const mine: Mine = { ...base, rows: [], sender: { name: "a" } };\n`;
    expect(
      written({
        returned: `${own}export function s(): Session { return mine; }`,
        awaited: `${own}export async function s(): Promise<Session> { return mine; }`,
        listed: `${own}const all = [mine];\nexport const s: readonly Session[] = all.map((one) => one);`,
        answered: `${own}const open = (): Mine => mine;\nexport const s: { open(): Session } = { open };`,
        spread: `${own}export const s: Session = { ...mine };`,
        kept: `${own}export const s = mine.rows.length;`,
      }),
    ).toEqual({
      returned: ["Session.sender"],
      awaited: ["Session.sender"],
      listed: ["Session.sender"],
      answered: ["Session.sender"],
      spread: ["Session.sender"],
      kept: [],
    });
  });

  test("a value inside a value that is handed over counts with its members", () => {
    const own = IMPORT.replace("Sender, Session", "ProviderModule, Sender");
    expect(
      written({
        inner: `${own}interface Mine { rows: []; state: "idle"; run(): { count: number }; sender: Sender }
          const mine: Mine = { ...base, rows: [], sender: { name: "a" } };
          const impl = { open: async () => mine };
          export const provider: ProviderModule = { impl };`,
      }),
    ).toEqual({ inner: ["Session.sender"] });
  });

  test("a name the compiler ties to nothing counts, unless its value is one the member could not hold", () => {
    expect(
      written({
        untied: `${IMPORT}const part: object = { sender: { name: "a" } };\nexport const s = part;`,
        bound: `${IMPORT}export const limits = { sender: 256 };`,
      }),
    ).toEqual({ untied: ["Session.sender"], bound: [] });
  });

  test("the same name on another named type, a reading and a private member do not count", () => {
    expect(
      written({
        other: `${IMPORT}interface Mail { sender: string }\nexport const mail: Mail = { sender: "a" };`,
        reading: `${IMPORT}export const s = (one: Session): string | undefined => one.sender?.name;`,
        private: `${IMPORT}export class S { private readonly sender = "a"; to() { return this.sender; } }`,
      }),
    ).toEqual({ other: [], reading: [], private: [] });
  });

  test("a new word of an older member counts where the package writes the member and holds the word", () => {
    expect(
      written({
        both: `${IMPORT}const word = "waiting" as const;\nexport const s: Session = { ...base, state: word };`,
        dotted: `${IMPORT}export const s: Session = { ...base, state: "v1.a=b" };`,
        part: `${IMPORT}export const s = [{ ...base, state: "busy" }, "v1.a"];`,
        member: `${IMPORT}export const s: Session = { ...base, state: "busy" };`,
        word: `import { counted } from "@libredb/provider-sdk/calls";\nexport const s = [counted(1), "waiting"];`,
      }),
    ).toEqual({ both: ["Session.state=waiting"], dotted: ["Session.state=v1.a=b"], part: [], member: [], word: [] });
  });

  test("a member a helper of the SDK writes counts for a package that reaches the helper, and for no other", () => {
    const from = '"@libredb/provider-sdk/calls"';
    expect(
      written({
        helper: `import { withSender } from ${from};\nexport const s = withSender;`,
        namespace: `import * as calls from ${from};\nexport const s = calls.withSender;`,
        exported: `export { withSender } from ${from};`,
        shorthand: `import { withSender } from ${from};\nexport const s = { withSender };`,
        word: `import { waiting } from ${from};\nexport const s = waiting;`,
        neighbour: `import { counted, senderOf } from ${from};\nexport const s = [counted(1), senderOf];`,
        type: `import type { withSender } from ${from};\nexport type S = typeof withSender;`,
      }),
    ).toEqual({
      helper: ["Session.sender"],
      namespace: ["Session.sender"],
      exported: ["Session.sender"],
      shorthand: ["Session.sender"],
      word: ["Session.state=waiting"],
      neighbour: [],
      type: [],
    });
  });

  test("a helper of the SDK counts however a package takes it out of the module, by an object pattern or by its name as a string", () => {
    const from = '"@libredb/provider-sdk/calls"';
    const sources = {
      pattern: `import * as calls from ${from};\nconst { withSender } = calls;\nexport const s = withSender;`,
      renamed: `import * as calls from ${from};\nconst { withSender: give } = calls;\nexport const s = give;`,
      quoted: `import * as calls from ${from};\nconst { "withSender": give } = calls;\nexport const s = give;`,
      dynamic: `const { withSender } = await import(${from});\nexport const s = withSender;`,
      dynamicRenamed: `const { withSender: give } = await import(${from});\nexport const s = give;`,
      parameter: `export const s = import(${from}).then(({ withSender }) => withSender);`,
      element: `import * as calls from ${from};\nexport const s = calls["withSender"];`,
      dynamicElement: `export const s = (await import(${from}))["withSender"];`,
    };
    expect(written(sources)).toEqual(
      Object.fromEntries(Object.keys(sources).map((name) => [name, ["Session.sender"]])),
    );
    expect(
      written({
        neighbour: `import * as calls from ${from};\nconst { counted, senderOf: of } = calls;\nexport const s = [counted, of, calls["counted"]];`,
      }),
    ).toEqual({ neighbour: [] });
  });

  test("each use names its place, the helper of the SDK included", () => {
    const root = plantedSources({
      own: `${IMPORT}export const s: Session = { ...base, sender: { name: "a" } };`,
      helper: 'import { withSender } from "@libredb/provider-sdk/calls";\nexport const s = withSender;',
    });
    const found = membersWritten(root, ["providers/own", "providers/helper"], ["Session.sender"]);
    expect(found.get("providers/own")?.get("Session.sender")).toBe("providers/own/src/index.ts:3");
    expect(found.get("providers/helper")?.get("Session.sender")).toBe("sdk/src/calls/helpers.ts:4");
  });

  test("sources that never reach the SDK are refused, since no value of theirs could be tied to a member", () => {
    expect(() => written({ alone: "export const answer = 1;" })).toThrow(
      "no source of providers/alone reaches the SDK at ",
    );
  });

  test("the repository's SDK hands the host the members an older Studio refused, and its helpers write them for a package", () => {
    const sdk = path.join(REPOSITORY_ROOT, "sdk");
    const members = [
      "ActiveSessionDetails.sender",
      "RowBatch.newColumns",
      "RowBatch.nextRowBytes",
      "ResultSource.runsWhole",
    ];
    const handed = answerMembers(path.join(sdk, "src", "calls", "index.ts"), path.join(sdk, "src"));
    for (const member of [...members, "Refinement.transactionalDdl", "SourceEnd.boundApplied"]) {
      expect([member, handed.members.has(member)]).toEqual([member, true]);
    }

    const root = temporary();
    const exported: Record<string, [string, string]> = {
      rowsSource: ["calls", "rowsSource"],
      readerSource: ["calls", "readerSource"],
      rowQueue: ["calls", "rowQueue"],
      sender: ["sql", "readStatementSender"],
      define: ["calls", "defineProvider"],
      budget: ["calls", "BATCH_MAX_BYTES"],
    };
    plant(
      root,
      Object.fromEntries(
        Object.entries(exported).map(([name, [entry, symbol]]) => [
          `providers/${name}/src/index.ts`,
          `import { ${symbol} } from "@libredb/provider-sdk/${entry}";\nexport const s = ${symbol};`,
        ]),
      ),
    );
    mkdirSync(path.join(root, "node_modules", "@libredb"), { recursive: true });
    for (const link of ["sdk", "node_modules/@libredb/provider-sdk"])
      symlinkSync(sdk, path.join(root, link), "junction");
    const names = Object.keys(exported);
    const found = membersWritten(
      root,
      names.map((name) => `providers/${name}`),
      members,
    );
    expect(
      Object.fromEntries(names.map((name) => [name, [...(found.get(`providers/${name}`)?.keys() ?? [])].sort()])),
    ).toEqual({
      rowsSource: ["ResultSource.runsWhole"],
      readerSource: ["RowBatch.newColumns", "RowBatch.nextRowBytes"],
      rowQueue: ["RowBatch.nextRowBytes"],
      sender: ["ActiveSessionDetails.sender"],
      define: [],
      budget: [],
    });
  });
});

describe("the needs of a release", () => {
  /** The tarball npm would hold of a planted SDK. */
  const packedSdk = ({ directory }: UnpackedSdk): Uint8Array =>
    tarballOf(
      ...readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .map((file) =>
          tarEntry(`package/${path.relative(directory, file).split(path.sep).join("/")}`, readFileSync(file)),
        ),
    );
  const SDKS: Readonly<Record<string, Uint8Array>> = {
    "0.23.0": packedSdk(plantedSdk("0.23.0", admitting("0.23.0", ["a"]), FIRST_TYPES)),
    "0.24.0": packedSdk(plantedSdk("0.24.0", admitting("0.24.0", ["a", "b"]), SECOND_TYPES)),
  };
  const OWN = {
    version: "0.25.0",
    tarball: packedSdk(plantedSdk("0.25.0", admitting("0.25.0", ["a", "b", "c"]), THIRD_TYPES)),
  };
  const SOURCES = {
    plain: `${IMPORT}export const rows = (session: Session) => session.rows;`,
    sender: `${IMPORT}export const s: Session = { ...base, sender: { name: "a" } };`,
    tags: `${IMPORT}export const s: Session = { ...base, sender: { name: "a", tags: 1 } };`,
  };

  /**
   * What the release works out for the planted providers, and the SDKs it fetched. The commit's SDK is the run's own, or
   * 0.24.0 unless `commit` names another.
   */
  function workedOut(options: {
    versions?: readonly string[];
    commit?: string;
    own?: typeof OWN | null;
    members: Readonly<Record<string, readonly string[]>>;
    runtime?: unknown;
  }): ReturnType<typeof workOutNeeds> & { fetched: string[] } {
    const fetched: string[] = [];
    const worked = workOutNeeds({
      root: plantedSources(SOURCES, options.own?.version ?? options.commit ?? "0.24.0"),
      temp: temporary(),
      registry: {
        sdkVersions: () => options.versions ?? ["0.0.0-stage", "0.9.0", "0.24.0", "0.23.0", "0.24.0-rc.1"],
        tarball: (name, version) => {
          fetched.push(`${name}@${version}`);
          return SDKS[version] as Uint8Array;
        },
      },
      own: options.own ?? null,
      added: Object.entries(options.members).map(([name, members]) => ({
        name: `@libredb/provider-${name}`,
        version: "1.0.0",
        manifest: { members, runtime: options.runtime },
        directory: `providers/${name}`,
      })),
    });
    return { ...worked, fetched };
  }

  test("are the higher of what the manifest and the answers need, each with its reason", () => {
    const { needs, members, releasedSdk, fetched } = workedOut({
      own: OWN,
      members: { plain: ["b"], sender: ["a"], tags: ["b"] },
    });
    // The run's own SDK is read from its tarball, for no registry holds it yet.
    expect(fetched).toEqual(["@libredb/provider-sdk@0.23.0", "@libredb/provider-sdk@0.24.0"]);
    expect(needs).toEqual([
      { name: "@libredb/provider-plain", version: "1.0.0", sdk: "0.24.0", reason: "its manifest" },
      {
        name: "@libredb/provider-sender",
        version: "1.0.0",
        sdk: "0.24.0",
        reason: "Session.sender, written at providers/sender/src/index.ts:3",
      },
      {
        name: "@libredb/provider-tags",
        version: "1.0.0",
        sdk: "0.25.0",
        reason: "Sender.tags, written at providers/tags/src/index.ts:3",
      },
    ]);
    // Each newer member with the packages that write it, also where a newer one decides the need.
    expect(members).toEqual([
      { member: "Session.sender", sdk: "0.24.0", packages: 2 },
      { member: "Sender.tags", sdk: "0.25.0", packages: 1 },
      { member: "Line.at", sdk: "0.24.0", packages: 0 },
      { member: "Session.state=waiting", sdk: "0.24.0", packages: 0 },
      { member: "Session.state=v1.a=b", sdk: "0.24.0", packages: 0 },
      { member: "Part.part", sdk: "0.24.0", packages: 0 },
      { member: "Plan.cost", sdk: "0.24.0", packages: 0 },
    ]);
    expect(releasedSdk).toBeNull();
  });

  test("an answer's older need leaves the manifest's newer one as it is", () => {
    expect(workedOut({ own: OWN, members: { sender: ["c"] } }).needs).toEqual([
      { name: "@libredb/provider-sender", version: "1.0.0", sdk: "0.25.0", reason: "its manifest" },
    ]);
  });

  test("name the variable a version needs its native file with", () => {
    const runtime = { native: [{ package: "acme", neededWith: "ACME_CLIENT" }] };
    expect(workedOut({ members: { plain: ["b"] }, runtime }).needs).toEqual([
      {
        name: "@libredb/provider-plain",
        version: "1.0.0",
        sdk: "0.24.0",
        reason: "its manifest",
        nativeWith: ["ACME_CLIENT"],
      },
    ]);
  });

  test("the run's own SDK stands in place of the registry's same version", () => {
    const { needs, releasedSdk, fetched } = workedOut({
      own: { version: "0.24.0", tarball: OWN.tarball },
      members: { plain: ["a"] },
    });
    // What the commit adds to an SDK that npm holds at the same version has no version of its own yet.
    expect(releasedSdk).toBe("0.24.0");
    expect(fetched).toEqual(["@libredb/provider-sdk@0.23.0"]);
    expect(needs).toEqual([
      { name: "@libredb/provider-plain", version: "1.0.0", sdk: "0.23.0", reason: "the oldest SDK a reader has" },
    ]);
  });

  test("a list of npm's that lacks the commit's SDK, which the run does not publish, is refused by its version", () => {
    expect(() => workedOut({ commit: "0.25.0", members: { tags: ["a"] } })).toThrow(
      "npm's list of the versions of @libredb/provider-sdk lacks 0.25.0, the SDK of this commit, so run the release again once npm lists it",
    );
  });

  test("no added version asks nothing, and a registry without the baseline is refused", () => {
    expect(workedOut({ members: {} })).toEqual({ needs: [], members: [], releasedSdk: null, fetched: [] });
    expect(() => workedOut({ versions: ["0.24.0"], members: { plain: ["a"] } })).toThrow(
      "the registry holds no @libredb/provider-sdk@0.23.0, the SDK every need is held against",
    );
  });
});
