/**
 * What a provider version needs of the Studio that installs it: the file `needs.json` of the provider catalog, which
 * the release builds beside `catalog.json`, so a Studio can tell a version that is too new for it from a broken one.
 *
 *     { "schema": "libredb.provider-needs/1", "baseline": "0.23.0",
 *       "studio": [{ "version": "2.9.0", "sdk": "0.21.0" }],
 *       "packages": { "<name>": { "<version>": { "sdk": "0.24.0" } } } }
 *
 * No Studio that reads this file holds an SDK older than `baseline`, which is never raised. A version with a row needs
 * the SDK its row names, and a version without one needs no more than the baseline: a row at the baseline or under it
 * is never written. `studio` is every Studio release on npm that states an exact SDK, in order, so a reader can name
 * the release that brings the SDK a row asks for. `nativeWith` in a row names the environment variables without which
 * the version never needs the native files its manifest declares, and stands only where each of its native packages
 * names one (`runtime.native[].neededWith`). The release never changes a row it published. A reader ignores a member it
 * does not know, and this writer's own reader refuses one.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "@typescript/typescript6";
import { compareVersions, filesInTarball, isExactVersion, parse, Reader } from "./catalog";

/** The file's name in the catalog package. */
export const NEEDS_FILE = "needs.json";

/** No Studio that reads `needs.json` holds an older SDK. It is never raised: an older row would lose its meaning. */
export const NEEDS_BASELINE = "0.23.0";

const NEEDS_SCHEMA = "libredb.provider-needs/1";

/** The form of an environment variable's name, as the manifest schema holds `neededWith`. */
const VARIABLE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** How long one SDK's validator may take over every manifest of a release. */
const VALIDATOR_TIMEOUT_MS = 120_000;

/** A Studio release on npm and the provider SDK it holds. */
export interface StudioRelease {
  readonly version: string;
  readonly sdk: string;
}

/** What a provider version needs: the oldest SDK whose host reads it, and the variables it needs a native file with. */
interface Need {
  readonly sdk: string;
  /** In code unit order; absent where the version declares no native file, or needs one always. */
  readonly nativeWith?: readonly string[];
}

/** What `needs.json` states beside its schema and its baseline. */
export interface Needs {
  readonly studio: readonly StudioRelease[];
  readonly packages: Readonly<Record<string, Readonly<Record<string, Need>>>>;
}

/** A provider version and what it needs. */
export interface PackageNeed extends Need {
  readonly name: string;
  readonly version: string;
}

/** The variables at `pointer`, at least one, in order and each once. */
function readVariables(reader: Reader, value: unknown, pointer: string): string[] {
  if (!Array.isArray(value)) return reader.refuse(pointer, "the wrong type");
  if (value.length === 0) reader.refuse(pointer, "too few");
  return value.map((item: unknown, index) => {
    const variable = reader.text(item, `${pointer}/${index}`, (text) => VARIABLE.test(text));
    if (index > 0 && value[index - 1] >= variable) reader.refuse(`${pointer}/${index}`, "out of order");
    return variable;
  });
}

/** The needs in `text`, every member but `nativeWith` required and no other admitted; `source` names it in a refusal. */
export function readNeeds(text: string, source: string): Needs {
  const reader = new Reader(source);
  const document = reader.closed(parse(text, reader), ["schema", "baseline", "studio", "packages"], "");
  if (document.schema !== NEEDS_SCHEMA) reader.refuse("/schema", "not the value allowed");
  if (document.baseline !== NEEDS_BASELINE) reader.refuse("/baseline", "not the value allowed");
  if (!Array.isArray(document.studio)) return reader.refuse("/studio", "the wrong type");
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
    const isNative = Object.hasOwn(reader.object(value, pointer), "nativeWith");
    const row = reader.closed(value, isNative ? ["sdk", "nativeWith"] : ["sdk"], pointer);
    const sdk = reader.text(row.sdk, `${pointer}/sdk`, isExactVersion);
    if (compareVersions(sdk, NEEDS_BASELINE) <= 0) reader.refuse(`${pointer}/sdk`, "out of range");
    return isNative ? { sdk, nativeWith: readVariables(reader, row.nativeWith, `${pointer}/nativeWith`) } : { sdk };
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
 * adds to the catalog, that needs more than the baseline, and the Studio releases npm holds now. A version with
 * `nativeWith` always needs more, since the manifest member it is read from came after the baseline.
 */
export function nextNeeds(input: {
  published: Needs | null;
  studio: readonly StudioRelease[];
  added: readonly PackageNeed[];
}): Needs {
  const packages: Record<string, Record<string, Need>> = {};
  for (const [name, versions] of Object.entries(input.published?.packages ?? {})) packages[name] = { ...versions };
  for (const { name, version, sdk, nativeWith: variables } of input.added) {
    if (compareVersions(sdk, NEEDS_BASELINE) <= 0) continue;
    (packages[name] ??= {})[version] = variables === undefined ? { sdk } : { sdk, nativeWith: variables };
  }
  return { studio: input.studio, packages };
}

/**
 * The variables with which the package of `manifest` needs its native files: those its `runtime.native` names, in code
 * unit order. Undefined where one of its native packages names none, since that one is always needed, and where it
 * declares none.
 */
export function nativeWith(manifest: unknown): string[] | undefined {
  const { runtime } = manifest as { runtime?: { native?: readonly { readonly neededWith?: string }[] } };
  const variables = (runtime?.native ?? []).map(({ neededWith }) => neededWith);
  const stated = variables.filter((variable) => variable !== undefined);
  return stated.length === 0 || stated.length < variables.length ? undefined : [...new Set(stated)].sort();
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

/** How the SDK's declarations and the packages' sources are read; the type packages are this repository's. */
const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  resolveJsonModule: true,
  types: ["node"],
  typeRoots: [path.resolve(import.meta.dir, "..", "..", "node_modules", "@types")],
};

/** The types of the calls entry that hold everything a package hands the host: its module, and its functions' answers. */
const ANSWER_ROOTS = ["ProviderModule", "FunctionAnswer"] as const;

/** What a package hands the host, by one SDK's types. */
export interface AnswerMembers {
  /**
   * Each member, as `Type.member`, and each word a member may hold, as `Type.member=word`, with the members whose type
   * leads to it.
   */
  readonly members: ReadonlyMap<string, ReadonlySet<string>>;
  /** Each step from a member to one of its type, as `Type.member>member`, whatever that type is called. */
  readonly steps: ReadonlySet<string>;
}

/** The member a key of `AnswerMembers` names, `Type.member`, its last name, and the word it names of it, if any. */
function partsOfKey(key: string): { member: string; name: string; word: string | undefined } {
  const at = key.indexOf("=");
  const member = at === -1 ? key : key.slice(0, at);
  return { member, name: member.slice(member.lastIndexOf(".") + 1), word: at === -1 ? undefined : key.slice(at + 1) };
}

/** Whether `file`, as the compiler names it, is under `directory`. */
function isUnder(file: string, directory: string): boolean {
  return file.startsWith(`${directory.split(path.sep).join("/")}/`);
}

/** The named type `declaration` is a member of, with the members between them, or null for one of a value. */
function ownerOf(declaration: ts.Node): string | null {
  const between: string[] = [];
  for (let node = declaration.parent; node !== undefined; node = node.parent) {
    if (ts.isObjectLiteralExpression(node)) return null;
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassDeclaration(node)) {
      return [node.name?.text ?? "", ...between].join(".");
    }
    if (ts.isPropertySignature(node)) between.unshift(node.name.getText());
  }
  return null;
}

/** The types `type` is a union or an intersection of, or itself. */
function partsOf(type: ts.Type): readonly ts.Type[] {
  return type.isUnionOrIntersection() ? type.types.flatMap(partsOf) : [type];
}

/** The types a generic type is given, such as the element of an array and the answer of a promise. */
function givenTypes(checker: ts.TypeChecker, type: ts.Type): readonly ts.Type[] {
  const isReference = ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0;
  return isReference ? checker.getTypeArguments(type as ts.TypeReference) : [];
}

/**
 * Every member a package hands the host by the types of the calls entry `entry`, whose SDK's files are under `own`:
 * those of the answer roots, of what their functions answer, and of what they hand to a function the host gave them.
 */
export function answerMembers(entry: string, own: string): AnswerMembers {
  const program = ts.createProgram([entry], COMPILER_OPTIONS);
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  const module = source === undefined ? undefined : checker.getSymbolAtLocation(source);
  const exported = module === undefined ? [] : checker.getExportsOfModule(module);
  const members = new Map<string, Set<string>>();
  const steps = new Set<string>();
  const seen = new Set<string>();
  /** Reads `type`, which the member `via` leads to, `handed` to the host or given by it. */
  const visit = (type: ts.Type, handed: boolean, via: string): void => {
    const visited = `${(type as ts.Type & { id: number }).id} ${handed} ${via}`;
    if (seen.has(visited)) return;
    seen.add(visited);
    const found = (key: string): void => {
      if (handed) members.set(key, (members.get(key) ?? new Set()).add(via));
    };
    if (type.isStringLiteral()) found(`${via}=${type.value}`);
    if (type.isUnionOrIntersection()) {
      for (const part of type.types) visit(part, handed, via);
      return;
    }
    if ((type.flags & ts.TypeFlags.Instantiable) !== 0) {
      const constraint = checker.getBaseConstraintOfType(type);
      if (constraint !== undefined && constraint !== type) visit(constraint, handed, via);
      return;
    }
    for (const given of givenTypes(checker, type)) visit(given, handed, via);
    for (const signature of type.getCallSignatures()) {
      if (signature.declaration === undefined || !isUnder(signature.declaration.getSourceFile().fileName, own))
        continue;
      visit(signature.getReturnType(), handed, via);
      for (const parameter of signature.parameters) visit(checker.getTypeOfSymbol(parameter), !handed, via);
    }
    for (const property of type.getProperties()) {
      const declaration = property.declarations?.find((one) => isUnder(one.getSourceFile().fileName, own));
      if (declaration === undefined) continue;
      const key = `${ownerOf(declaration)}.${property.name}`;
      found(key);
      if (handed) steps.add(`${via}>${property.name}`);
      visit(checker.getTypeOfSymbol(property), handed, key);
    }
  };
  for (const root of ANSWER_ROOTS) {
    const symbol = exported.find(({ name }) => name === root);
    if (symbol === undefined) throw new Error(`export no ${root}`);
    const target = (symbol.flags & ts.SymbolFlags.Alias) === 0 ? symbol : checker.getAliasedSymbol(symbol);
    visit(checker.getDeclaredTypeOfSymbol(target), true, root);
  }
  if (members.size === 0) throw new Error("name no member a package hands the host");
  return { members, steps };
}

/** What a package hands the host by the types of the unpacked SDK `sdk`; types that cannot be read are refused. */
function sdkMembers(sdk: UnpackedSdk): AnswerMembers {
  const manifest = JSON.parse(readFileSync(path.join(sdk.directory, "package.json"), "utf8")) as {
    exports: { "./calls": { types: string } };
  };
  try {
    return answerMembers(path.join(sdk.directory, manifest.exports["./calls"].types), sdk.directory);
  } catch (error) {
    throw new Error(`the types of the SDK ${sdk.version} ${(error as Error).message}`, { cause: error });
  }
}

/**
 * The members of an answer, and the words of one, that came after the first of `sdks`, which are in order, each with
 * the SDK that brought it, by the released SDKs' own types, so nothing is listed by hand. The types of one SDK alone are
 * read too, though none is newer then: a pull request whose SDK cannot be read fails there, and not at its release.
 *
 * A member of a type that is new itself is left out where only newer members lead to that type, since a package cannot
 * write it without one of them. A type that got another name is no new one: its members are known by the step that
 * leads to them.
 */
export function newerMembers(sdks: readonly UnpackedSdk[]): Map<string, string> {
  const newer = new Map<string, string>();
  const read = sdks.map(sdkMembers);
  const last = read.at(-1) as AnswerMembers;
  const isRoot = (key: string): boolean => (ANSWER_ROOTS as readonly string[]).includes(key);
  const holds = (sdk: AnswerMembers, key: string): boolean => {
    if (isRoot(key) || sdk.members.has(key)) return true;
    const { name, word } = partsOfKey(key);
    return word === undefined && [...(last.members.get(key) ?? [])].some((via) => sdk.steps.has(`${via}>${name}`));
  };
  for (const [key, vias] of last.members) {
    const first = read.findLastIndex((sdk) => !holds(sdk, key)) + 1;
    const before = read[first - 1];
    if (before === undefined) continue;
    const { member, name, word } = partsOfKey(key);
    const holder = word === undefined ? member.slice(0, -name.length) : member;
    const isHolderNew = ![...before.members.keys()].some((one) => one.startsWith(holder));
    if (isHolderNew && ![...vias].some((via) => holds(before, via))) continue;
    newer.set(key, (sdks[first] as UnpackedSdk).version);
  }
  return newer;
}

/** What one piece of source does of its own: the members it writes, the texts it holds and the SDK's pieces it uses. */
interface SourceUse {
  /** Each newer member it writes, with the place of the first write. */
  readonly writes: Map<string, string>;
  readonly texts: Set<string>;
  readonly reached: Set<ts.Node>;
}

/** The name an object's or a class's member is written under, where the source states it. */
function statedName(name: ts.PropertyName | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
}

/**
 * For each package directory of `directories` the newer `members` of an answer it writes, each with the place of a
 * write. A package writes a member where its own source does, and where a piece of the SDK does that its source
 * reaches as a value: a helper that writes the member for a package needs the newer host as much as the package's own
 * line does. Every package imports the SDK from its source in this repository, so one program of the compiler sees
 * both.
 *
 * A write is an object's or a class's member, an assignment, and a value of another type with the member that is handed
 * over where the SDK's type is asked for. A name the compiler ties to members of other named types alone is none, and
 * neither is a value that the member could not hold, such as the SDK's bound or check of it. A name tied to nothing
 * counts, since a need that is too high offers an update late and one that is too low breaks an engine. So a property
 * that only has the same name can count too, and a new member with a common name can hold back every package. A word
 * counts where the member is written and the word stands as a string of its own anywhere in what the package holds or
 * reaches; one that is only an object's key without quotes, a part of a template or a word of a type is not seen.
 *
 * What the walk does not see: a member whose name is computed when the code runs, is a text a function is given, or is
 * assigned under a constant's name (`answer[KEY] = value`); a member that a value typed `any`, parsed JSON or a driver
 * brings; an answer of a type of the package's own that is cast through `unknown` or is never asked for as the SDK's
 * type, such as one that only goes through a generic function; an answer written in a file that is not TypeScript; a
 * piece of the SDK that is taken out of a module in another way than by its name, by a bare string or by an object
 * pattern, such as by a constant's name (`calls[KEY]`), by an assignment (`({ name } = calls)`), by a mapped type or
 * with the whole module handed on; a member of an error a package throws; and a wider value of an older member that is
 * no word, such as `null` or a number.
 */
export function membersWritten(
  root: string,
  directories: readonly string[],
  members: readonly string[],
): Map<string, Map<string, string>> {
  // `native`, as the compiler follows a link: on Windows that also spells out a short name such as RUNNER~1.
  const sdk = realpathSync.native(path.join(root, "sdk", "src"));
  const filesOf = new Map(
    directories.map((directory) => {
      const source = path.join(realpathSync.native(path.join(root, directory)), "src");
      const files = (readdirSync(source, { recursive: true }) as string[]).filter((file) => /\.[cm]?ts$/.test(file));
      return [directory, files.map((file) => path.join(source, file))] as const;
    }),
  );
  const program = ts.createProgram([...filesOf.values()].flat(), COMPILER_OPTIONS);
  const checker = program.getTypeChecker();

  /** The members looked for, by name; a word's is the member that holds it. */
  const byName = new Map<string, Set<string>>();
  for (const key of members) {
    const { member, name } = partsOfKey(key);
    byName.set(name, (byName.get(name) ?? new Set()).add(member));
  }

  /** What each of them holds by the SDK's own type, to tell a value of it from a bound or a check under its name. */
  const held = new Map<string, ts.Type>();
  const readHeld = (node: ts.Node): void => {
    if ((ts.isPropertySignature(node) || ts.isMethodSignature(node)) && byName.has(node.name.getText())) {
      held.set(`${ownerOf(node)}.${node.name.getText()}`, checker.getTypeAtLocation(node));
    }
    ts.forEachChild(node, readHeld);
  };
  const sdkFiles = program.getSourceFiles().filter((file) => isUnder(file.fileName, sdk));
  // Without the SDK's own types a value that is handed over, or that a helper of the SDK writes, would not be tied to
  // its member, and a need could be stated too low.
  if (sdkFiles.length === 0) throw new Error(`no source of ${directories.join(", ")} reaches the SDK at ${sdk}`);
  for (const file of sdkFiles) readHeld(file);
  const couldBe = (value: ts.Type, member: string): boolean => {
    const type = held.get(member);
    return type === undefined || checker.isTypeAssignableTo(value, type) || checker.isTypeAssignableTo(type, value);
  };

  const leading = new Map<ts.Type, boolean>();
  /** Whether a value of type `type` holds one of the members anywhere, by the SDK's types. */
  const leads = (type: ts.Type): boolean => {
    const known = leading.get(type);
    if (known !== undefined) return known;
    const seen = new Set([type]);
    let found = false;
    for (const one of seen) {
      for (const part of partsOf(one)) {
        for (const given of givenTypes(checker, part)) seen.add(given);
        for (const signature of part.getCallSignatures()) seen.add(signature.getReturnType());
        for (const property of part.getProperties()) {
          const own = property.declarations?.find((declaration) => isUnder(declaration.getSourceFile().fileName, sdk));
          if (own === undefined) continue;
          found ||= byName.get(property.name)?.has(`${ownerOf(own)}.${property.name}`) === true;
          seen.add(checker.getTypeOfSymbol(property));
        }
      }
      if (found) break;
    }
    leading.set(type, found);
    return found;
  };

  const placeOf = (node: ts.Node): string => {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const shown = isUnder(file.fileName, sdk)
      ? path.join("sdk", "src", path.relative(sdk, file.fileName))
      : path.relative(realpathSync.native(root), file.fileName);
    return `${shown.split(path.sep).join("/")}:${line}`;
  };

  /** The top-level statement of the SDK's source that declares `symbol`, or undefined for a symbol of another place. */
  const pieceOf = (symbol: ts.Symbol | undefined): ts.Node | undefined => {
    if (symbol === undefined) return undefined;
    const target = (symbol.flags & ts.SymbolFlags.Alias) === 0 ? symbol : checker.getAliasedSymbol(symbol);
    let node: ts.Node | undefined = target.valueDeclaration;
    // A namespace import names the whole module, and what the source takes of it is a symbol of its own.
    if (node === undefined || ts.isSourceFile(node) || !isUnder(node.getSourceFile().fileName, sdk)) return undefined;
    while (!ts.isSourceFile(node.parent)) node = node.parent;
    return node;
  };

  const read = (piece: ts.Node): SourceUse => {
    const use: SourceUse = { writes: new Map(), texts: new Set(), reached: new Set() };
    const write = (member: string, at: ts.Node): void => {
      if (!use.writes.has(member)) use.writes.set(member, placeOf(at));
    };
    /** `value` is written as the member `name` of a value that `types` are asked for, or that no type is asked for. */
    const named = (
      name: string | undefined,
      types: readonly (ts.Type | undefined)[],
      value: ts.Node,
      at: ts.Node,
    ): void => {
      if (name === undefined) return;
      for (const member of byName.get(name) ?? []) {
        if (!couldBe(checker.getTypeAtLocation(value), member)) continue;
        const owners = types
          .flatMap((type) => (type === undefined ? [] : partsOf(type)))
          .flatMap((type) => type.getProperty(name)?.declarations ?? [])
          .map(ownerOf);
        if (owners.length === 0 || owners.some((owner) => owner === null || `${owner}.${name}` === member)) {
          write(member, at);
        }
      }
    };
    const compared = new Map<ts.Type, Set<ts.Type>>();
    /** A value of type `from` is handed over as a `to`: a member `to` has of the SDK and `from` of its own is written. */
    const handedAs = (from: ts.Type, to: ts.Type, at: ts.Node): void => {
      if (from === to || compared.get(from)?.has(to) === true) return;
      compared.set(from, (compared.get(from) ?? new Set()).add(to));
      if (from.isUnionOrIntersection() || to.isUnionOrIntersection()) {
        for (const one of partsOf(from)) for (const other of partsOf(to)) handedAs(one, other, at);
        return;
      }
      if ((from.flags & to.flags & ts.TypeFlags.Object) === 0) return;
      const asked = givenTypes(checker, to);
      givenTypes(checker, from).forEach((given, index) => {
        const other = asked[index] ?? asked.at(-1);
        if (other !== undefined) handedAs(given, other, at);
      });
      for (const one of from.getCallSignatures()) {
        for (const other of to.getCallSignatures()) handedAs(one.getReturnType(), other.getReturnType(), at);
      }
      for (const property of to.getProperties()) {
        const own = property.declarations?.find((one) => isUnder(one.getSourceFile().fileName, sdk));
        const brought = own === undefined ? undefined : from.getProperty(property.name);
        if (own === undefined || brought === undefined) continue;
        const member = `${ownerOf(own)}.${property.name}`;
        if (byName.get(property.name)?.has(member) === true && !brought.declarations?.includes(own)) write(member, at);
        handedAs(checker.getTypeOfSymbol(brought), checker.getTypeOfSymbol(property), at);
      }
    };
    const reach = (symbol: ts.Symbol | undefined): void => {
      const reached = pieceOf(symbol);
      if (reached !== undefined && reached !== piece) use.reached.add(reached);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
      if (ts.isExportDeclaration(node) && node.isTypeOnly) return;
      if (ts.isHeritageClause(node)) {
        if (node.token === ts.SyntaxKind.ExtendsKeyword) for (const { expression } of node.types) visit(expression);
        return;
      }
      if (ts.isTypeNode(node)) return;
      if (ts.isStringLiteralLike(node)) {
        use.texts.add(node.text);
        // The name in `calls["name"]` has the symbol it takes; any other text has none of the SDK's.
        reach(checker.getSymbolAtLocation(node));
      }
      if (ts.isIdentifier(node)) {
        reach(
          ts.isShorthandPropertyAssignment(node.parent)
            ? checker.getShorthandAssignmentValueSymbol(node.parent)
            : checker.getSymbolAtLocation(node),
        );
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        // The name alone is a variable of the package's own, so what it takes is asked of the value taken apart.
        const taken = statedName((node.propertyName ?? node.name) as ts.PropertyName);
        if (taken !== undefined) reach(checker.getTypeAtLocation(node.parent).getProperty(taken));
      }
      if (ts.isObjectLiteralExpression(node)) {
        const asked = checker.getContextualType(node);
        for (const element of node.properties) {
          if (!ts.isSpreadAssignment(element)) named(statedName(element.name), [asked], element, element);
          else if (asked !== undefined && leads(asked))
            handedAs(checker.getTypeAtLocation(element.expression), asked, element);
        }
      } else if (ts.isExpression(node) && !ts.isLiteralExpression(node)) {
        const asked = checker.getContextualType(node);
        if (asked !== undefined && leads(asked)) handedAs(checker.getTypeAtLocation(node), asked, node);
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const { left } = node;
        const name = ts.isPropertyAccessExpression(left)
          ? left.name.text
          : ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression)
            ? left.argumentExpression.text
            : undefined;
        if (name !== undefined) {
          named(name, [checker.getTypeAtLocation((left as ts.AccessExpression).expression)], node.right, node);
        }
      }
      if (ts.isClassLike(node)) {
        const asked = (node.heritageClauses ?? [])
          .flatMap(({ types }) => types)
          .map((type) => checker.getTypeAtLocation(type));
        const fields = node.members.flatMap((member): readonly (ts.ClassElement | ts.ParameterDeclaration)[] =>
          ts.isConstructorDeclaration(member)
            ? member.parameters.filter((parameter) => ts.isParameterPropertyDeclaration(parameter, member))
            : [member],
        );
        const hidden = ts.ModifierFlags.Private | ts.ModifierFlags.Protected | ts.ModifierFlags.Static;
        for (const field of fields) {
          if ((ts.getCombinedModifierFlags(field) & hidden) !== 0) continue;
          named(statedName(field.name as ts.PropertyName | undefined), asked, field, field);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(piece);
    return use;
  };

  const pieces = new Map<ts.Node, SourceUse>();
  return new Map(
    directories.map((directory) => {
      const own = (filesOf.get(directory) ?? []).map((file) => read(program.getSourceFile(file) as ts.SourceFile));
      const uses = [...own];
      const reached = new Set<ts.Node>();
      for (const use of uses) {
        for (const piece of use.reached) {
          if (reached.has(piece)) continue;
          reached.add(piece);
          const found = pieces.get(piece) ?? read(piece);
          pieces.set(piece, found);
          // The loop goes on over what it adds here, so what a helper reaches is read too.
          uses.push(found);
        }
      }
      const writes = new Map<string, string>();
      for (const key of members) {
        const { member, word } = partsOfKey(key);
        const place = uses.find((use) => use.writes.has(member))?.writes.get(member);
        if (place === undefined) continue;
        if (word === undefined || uses.some((use) => use.texts.has(word))) writes.set(key, place);
      }
      return [directory, writes] as const;
    }),
  );
}

/** What the needs of a release are worked out from. */
export interface NeedsInput {
  /** The repository root. */
  readonly root: string;
  /** The run's temporary directory. */
  readonly temp: string;
  /** What the registry is asked. */
  readonly registry: {
    sdkVersions(): readonly string[];
    tarball(name: string, version: string): Uint8Array;
  };
  /** The SDK this run packed, or null; it stands in place of the registry's same version. */
  readonly own: { readonly version: string; readonly tarball: Uint8Array } | null;
  /** The versions to work out, each with its package's repository-relative directory. */
  readonly added: readonly (AddedVersion & { readonly directory: string })[];
}

/** A need, and why it is no lower. */
export interface ReasonedNeed extends PackageNeed {
  readonly reason: string;
}

/** A member newer than the baseline, the SDK that brought it, and how many of the versions worked out write it. */
export interface MemberUse {
  readonly member: string;
  readonly sdk: string;
  readonly packages: number;
}

/** What `workOutNeeds` answers. */
export interface WorkedOutNeeds {
  readonly needs: readonly ReasonedNeed[];
  /** Each newer member, the one that holds back the most packages first. */
  readonly members: readonly MemberUse[];
  /**
   * The version of the commit's SDK where npm holds it, or null. A member the commit adds to that SDK has no version of
   * its own yet, so no need shows it before the SDK has its next one.
   */
  readonly releasedSdk: string | null;
}

const SDK_NAME = "@libredb/provider-sdk";

/**
 * The SDKs a need is held against, unpacked under `input.temp`, in order: each release from the baseline on and the
 * run's own. Each is code from npm: it goes into a directory of its own, no install script of it runs, and `ajv`, the
 * one package it asks for, is this repository's, linked where the SDKs find it. With them goes the version of the
 * commit's SDK where npm holds it.
 *
 * npm's list can be behind what npm answers of one version. Without the SDK the packages are built on, a need would come
 * out too low, and no later run would correct it, so a list that lacks the commit's SDK is refused.
 */
function unpackedSdks(input: NeedsInput): { sdks: UnpackedSdk[]; releasedSdk: string | null } {
  const { own, registry } = input;
  const released = registry
    .sdkVersions()
    .filter((version) => !version.includes("-") && compareVersions(version, NEEDS_BASELINE) >= 0);
  const versions = [...new Set(own === null ? released : [...released, own.version])].sort(compareVersions);
  if (versions[0] !== NEEDS_BASELINE) {
    throw new Error(`the registry holds no ${SDK_NAME}@${NEEDS_BASELINE}, the SDK every need is held against`);
  }
  const commit = JSON.parse(readFileSync(path.join(input.root, "sdk", "package.json"), "utf8")) as { version: string };
  if (!versions.includes(commit.version)) {
    throw new Error(
      `npm's list of the versions of ${SDK_NAME} lacks ${commit.version}, the SDK of this commit, so run the release again once npm lists it`,
    );
  }
  const home = mkdtempSync(path.join(input.temp, "sdks-"));
  mkdirSync(path.join(home, "node_modules"));
  symlinkSync(path.join(input.root, "node_modules", "ajv"), path.join(home, "node_modules", "ajv"), "junction");
  const sdks = versions.map((version) => {
    const directory = path.join(home, version);
    const tarball = version === own?.version ? own.tarball : registry.tarball(SDK_NAME, version);
    for (const [file, bytes] of filesInTarball(tarball)) {
      mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
      writeFileSync(path.join(directory, file), bytes);
    }
    return { version, directory };
  });
  return { sdks, releasedSdk: released.includes(commit.version) ? commit.version : null };
}

/**
 * The need of each version of `input.added`, with its reason: the oldest SDK whose validator admits its manifest, or
 * the one that brought the newest member its answers hold, whichever is higher. With them goes what each newer member
 * holds back, so that a member whose common name holds back packages that do not write it is seen.
 */
export function workOutNeeds(input: NeedsInput): WorkedOutNeeds {
  const { added, root } = input;
  if (added.length === 0) return { needs: [], members: [], releasedSdk: null };
  const { sdks, releasedSdk } = unpackedSdks(input);
  const byManifest = manifestNeeds(sdks, added);
  const newer = newerMembers(sdks);
  const directories = added.map(({ directory }) => directory);
  const written =
    newer.size === 0 ? new Map<string, Map<string, string>>() : membersWritten(root, directories, [...newer.keys()]);
  const needs = added.map(({ name, version, directory, manifest }, index) => {
    let sdk = byManifest[index] as string;
    let reason = sdk === NEEDS_BASELINE ? "the oldest SDK a reader has" : "its manifest";
    for (const [member, place] of written.get(directory) ?? []) {
      const brought = newer.get(member) as string;
      if (compareVersions(brought, sdk) <= 0) continue;
      sdk = brought;
      reason = `${member}, written at ${place}`;
    }
    const variables = nativeWith(manifest);
    return { name, version, sdk, reason, ...(variables === undefined ? {} : { nativeWith: variables }) };
  });
  const members = [...newer]
    .map(([member, sdk]) => ({
      member,
      sdk,
      packages: directories.filter((directory) => written.get(directory)?.has(member)).length,
    }))
    .sort((a, b) => b.packages - a.packages);
  return { needs, members, releasedSdk };
}
