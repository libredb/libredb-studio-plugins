/**
 * The published form of a provider package (scripts/release/published-form.ts): the directory npm packs and publishes,
 * written from the package's build output and its committed files, and the two guards every tarball passes before any
 * publish. Each rule is one test over a package planted in a temporary directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkNoNativeFiles,
  checkOptionalDependencies,
  declaredNativeFiles,
  packageLinks,
  publishedPackageJson,
  writePublishedPackage,
} from "../../release/published-form";

const REPOSITORY_URL = "git+https://example.test/planted.git";

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "published-form-"));
  temporaries.push(directory);
  return directory;
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/**
 * A provider manifest with one native package of two targets, the second with a library, or none; with `sample`, a
 * second engine declaring a built-in sample whose asset is `sample/planted.db`.
 */
function providerManifest(native = true, sample = false): Record<string, unknown> {
  return {
    engines: [
      { id: "planted" },
      ...(sample ? [{ id: "planted-sample", sample: { fileName: "planted.db", asset: "sample/planted.db" } }] : []),
    ],
    runtime: {
      entry: "dist/index.mjs",
      ...(native
        ? {
            native: [
              {
                package: "planted-native",
                version: "1.2.3",
                targets: [
                  { os: "linux", cpu: "x64", libc: "glibc", file: "dist/native/linux-x64/planted.node" },
                  {
                    os: "darwin",
                    cpu: "arm64",
                    file: "dist/native/darwin-arm64/planted.node",
                    libraries: ["dist/native/darwin-arm64/libplanted.dylib"],
                  },
                ],
                nodeApi: 8,
              },
              {
                package: "@planted/other",
                version: "4.5.6",
                targets: [{ os: "win32", cpu: "x64", file: "dist/other/planted.node" }],
                nodeApi: 8,
              },
            ],
          }
        : {}),
    },
  };
}

const SOURCE_PACKAGE_JSON = {
  name: "@libredb/provider-planted",
  version: "0.1.0",
  description: "A planted provider.",
  license: "MIT",
  private: true,
  type: "module",
  types: "./src/index.ts",
  exports: { ".": "./src/index.ts" },
  scripts: { build: "node build.mjs" },
  dependencies: { "planted-driver": "1.0.0" },
  devDependencies: { esbuild: "0.28.2" },
};

/** A planted repository: its licence, one provider package and that package's build output. */
function planted(options: { native?: boolean; readme?: boolean; sample?: boolean; docs?: boolean } = {}): {
  packageDirectory: string;
  buildDirectory: string;
  licenseFile: string;
  out: string;
} {
  const root = temporary();
  const packageDirectory = path.join(root, "providers", "planted");
  write(path.join(root, "LICENSE"), "MIT License\n");
  write(path.join(packageDirectory, "package.json"), `${JSON.stringify(SOURCE_PACKAGE_JSON, null, 2)}\n`);
  write(
    path.join(packageDirectory, "libredb-provider.json"),
    `${JSON.stringify(providerManifest(options.native ?? true, options.sample ?? false), null, 2)}\n`,
  );
  if (options.readme) write(path.join(packageDirectory, "README.md"), "# Planted\n");
  if (options.docs) write(path.join(packageDirectory, "docs", "planted.md"), "# Planted\n");
  const buildDirectory = path.join(root, "build");
  write(path.join(buildDirectory, "dist", "index.mjs"), "export {};\n");
  write(path.join(buildDirectory, "dist", "chunk", "driver.cjs"), "module.exports = {};\n");
  write(path.join(buildDirectory, "THIRD_PARTY_NOTICES.txt"), "notices\n");
  if (options.sample) write(path.join(buildDirectory, "sample", "planted.db"), "sample");
  if (options.native ?? true) {
    write(path.join(buildDirectory, "dist", "native", "linux-x64", "planted.node"), "addon");
    write(path.join(buildDirectory, "dist", "native", "loader.cjs"), "module.exports = {};\n");
  }
  return { packageDirectory, buildDirectory, licenseFile: path.join(root, "LICENSE"), out: path.join(root, "out") };
}

/** Every file under `directory`, as sorted POSIX paths relative to it. */
function filesUnder(directory: string, prefix = ""): string[] {
  return readdirSync(path.join(directory, prefix))
    .flatMap((name) => {
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      return statSync(path.join(directory, relative)).isDirectory() ? filesUnder(directory, relative) : [relative];
    })
    .sort();
}

describe("the published package.json", () => {
  test("it holds name, version, description, license, type, repository, homepage, bugs and files, in that order, and nothing else for a package without native code", () => {
    const published = publishedPackageJson({
      source: SOURCE_PACKAGE_JSON,
      providerManifest: providerManifest(false),
      directory: "providers/planted",
      repositoryUrl: REPOSITORY_URL,
      files: ["dist", "libredb-provider.json", "THIRD_PARTY_NOTICES.txt"],
    });

    expect(published).toEqual({
      name: "@libredb/provider-planted",
      version: "0.1.0",
      description: "A planted provider.",
      license: "MIT",
      type: "module",
      repository: { type: "git", url: REPOSITORY_URL, directory: "providers/planted" },
      homepage: "https://example.test/planted/tree/main/providers/planted",
      bugs: "https://example.test/planted/issues",
      files: ["dist", "libredb-provider.json", "THIRD_PARTY_NOTICES.txt"],
    });
    expect(Object.keys(published)).toEqual([
      "name",
      "version",
      "description",
      "license",
      "type",
      "repository",
      "homepage",
      "bugs",
      "files",
    ]);
  });

  test("packageLinks answers the package's directory on the main branch as its homepage and the repository's issues as its bugs", () => {
    expect(packageLinks("git+https://github.com/libredb/libredb-studio-plugins.git", "providers/postgres")).toEqual({
      homepage: "https://github.com/libredb/libredb-studio-plugins/tree/main/providers/postgres",
      bugs: "https://github.com/libredb/libredb-studio-plugins/issues",
    });
    expect(packageLinks("git+https://github.com/libredb/libredb-studio-plugins.git", "sdk")).toEqual({
      homepage: "https://github.com/libredb/libredb-studio-plugins/tree/main/sdk",
      bugs: "https://github.com/libredb/libredb-studio-plugins/issues",
    });
  });

  test("packageLinks refuses a repository url that is not git+https://<host>/<path>.git, naming it", () => {
    for (const url of [
      "https://github.com/libredb/libredb-studio-plugins.git",
      "git+https://github.com/libredb/libredb-studio-plugins",
      "git+ssh://git@github.com/libredb/libredb-studio-plugins.git",
      "git+https://.git",
    ]) {
      expect(() => packageLinks(url, "sdk")).toThrow(`the repository url ${JSON.stringify(url)} is not`);
    }
  });

  test("a native package's optionalDependencies are each runtime.native package at its exact version, and nothing else", () => {
    const published = publishedPackageJson({
      source: SOURCE_PACKAGE_JSON,
      providerManifest: providerManifest(true),
      directory: "providers/planted",
      repositoryUrl: REPOSITORY_URL,
      files: ["dist"],
    });

    expect(published.optionalDependencies).toEqual({ "planted-native": "1.2.3", "@planted/other": "4.5.6" });
    expect(Object.keys(published).at(-1)).toBe("optionalDependencies");
    for (const field of ["private", "scripts", "dependencies", "devDependencies", "exports", "types"]) {
      expect(published).not.toHaveProperty(field);
    }
  });

  test("a source package.json missing a field the published one copies is refused, naming the field", () => {
    for (const field of ["name", "version", "description", "license", "type"]) {
      const source = { ...SOURCE_PACKAGE_JSON, [field]: undefined };
      expect(() =>
        publishedPackageJson({
          source,
          providerManifest: providerManifest(false),
          directory: "providers/planted",
          repositoryUrl: REPOSITORY_URL,
          files: ["dist"],
        }),
      ).toThrow(`providers/planted/package.json has no string "${field}"`);
    }
  });
});

describe("the native files a manifest declares", () => {
  test("declaredNativeFiles lists every target's file and libraries, and none for a package without runtime.native", () => {
    expect(declaredNativeFiles(providerManifest(true))).toEqual([
      "dist/native/linux-x64/planted.node",
      "dist/native/darwin-arm64/planted.node",
      "dist/native/darwin-arm64/libplanted.dylib",
      "dist/other/planted.node",
    ]);
    expect(declaredNativeFiles(providerManifest(false))).toEqual([]);
  });
});

describe("the published directory", () => {
  test("it holds the build output minus every declared native file, the committed manifest, the notices, the licence and the published package.json", () => {
    const { packageDirectory, buildDirectory, licenseFile, out } = planted();

    writePublishedPackage({
      packageDirectory,
      buildDirectory,
      licenseFile,
      out,
      directory: "providers/planted",
      repositoryUrl: REPOSITORY_URL,
    });

    expect(filesUnder(out)).toEqual([
      "LICENSE",
      "THIRD_PARTY_NOTICES.txt",
      "dist/chunk/driver.cjs",
      "dist/index.mjs",
      "dist/native/loader.cjs",
      "libredb-provider.json",
      "package.json",
    ]);
    expect(
      readFileSync(path.join(out, "libredb-provider.json")).equals(
        readFileSync(path.join(packageDirectory, "libredb-provider.json")),
      ),
    ).toBe(true);
    expect(readFileSync(path.join(out, "LICENSE"), "utf8")).toBe("MIT License\n");
    const published = JSON.parse(readFileSync(path.join(out, "package.json"), "utf8"));
    expect(published.files).toEqual(["THIRD_PARTY_NOTICES.txt", "dist", "libredb-provider.json"]);
    expect(published.optionalDependencies).toEqual({ "planted-native": "1.2.3", "@planted/other": "4.5.6" });
  });

  test("the package's README.md is published where it has one", () => {
    const { packageDirectory, buildDirectory, licenseFile, out } = planted({ readme: true, native: false });

    writePublishedPackage({
      packageDirectory,
      buildDirectory,
      licenseFile,
      out,
      directory: "providers/planted",
      repositoryUrl: REPOSITORY_URL,
    });

    expect(readFileSync(path.join(out, "README.md"), "utf8")).toBe("# Planted\n");
    expect(JSON.parse(readFileSync(path.join(out, "package.json"), "utf8")).files).toEqual([
      "THIRD_PARTY_NOTICES.txt",
      "dist",
      "libredb-provider.json",
    ]);
  });

  test("everything else the build wrote, a declared sample asset and the file beside it included, is published as the build wrote it", () => {
    const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false, sample: true });
    write(path.join(buildDirectory, "sample", "ATTRIBUTION.md"), "attribution\n");

    writePublishedPackage({
      packageDirectory,
      buildDirectory,
      licenseFile,
      out,
      directory: "providers/planted",
      repositoryUrl: REPOSITORY_URL,
    });

    expect(readFileSync(path.join(out, "sample", "planted.db"), "utf8")).toBe("sample");
    expect(readFileSync(path.join(out, "sample", "ATTRIBUTION.md"), "utf8")).toBe("attribution\n");
    expect(JSON.parse(readFileSync(path.join(out, "package.json"), "utf8")).files).toEqual([
      "THIRD_PARTY_NOTICES.txt",
      "dist",
      "libredb-provider.json",
      "sample",
    ]);
  });

  test("a declared sample asset the build did not write is refused, naming it", () => {
    const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false, sample: true });
    rmSync(path.join(buildDirectory, "sample"), { recursive: true });

    expect(() =>
      writePublishedPackage({
        packageDirectory,
        buildDirectory,
        licenseFile,
        out,
        directory: "providers/planted",
        repositoryUrl: REPOSITORY_URL,
      }),
    ).toThrow("the build of providers/planted wrote no sample/planted.db");
  });

  test("the package's docs/ is published where it has one", () => {
    const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false, docs: true });

    writePublishedPackage({
      packageDirectory,
      buildDirectory,
      licenseFile,
      out,
      directory: "providers/planted",
      repositoryUrl: REPOSITORY_URL,
    });

    expect(readFileSync(path.join(out, "docs", "planted.md"), "utf8")).toBe("# Planted\n");
    expect(JSON.parse(readFileSync(path.join(out, "package.json"), "utf8")).files).toEqual([
      "THIRD_PARTY_NOTICES.txt",
      "dist",
      "docs",
      "libredb-provider.json",
    ]);
  });

  test("a build that wrote a file the package's committed files or the published package.json supply is refused, naming it", () => {
    for (const extra of ["package.json", "libredb-provider.json", "LICENSE", "README.md", "docs/x.md"]) {
      const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false, sample: true });
      write(path.join(buildDirectory, extra), "{}\n");
      expect(() =>
        writePublishedPackage({
          packageDirectory,
          buildDirectory,
          licenseFile,
          out,
          directory: "providers/planted",
          repositoryUrl: REPOSITORY_URL,
        }),
      ).toThrow(`the build of providers/planted wrote ${extra.split("/")[0]}`);
    }
  });

  test("a build without THIRD_PARTY_NOTICES.txt or without dist/ is refused, naming what is missing", () => {
    for (const missing of ["THIRD_PARTY_NOTICES.txt", "dist"]) {
      const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false });
      rmSync(path.join(buildDirectory, missing), { recursive: true });
      expect(() =>
        writePublishedPackage({
          packageDirectory,
          buildDirectory,
          licenseFile,
          out,
          directory: "providers/planted",
          repositoryUrl: REPOSITORY_URL,
        }),
      ).toThrow(`the build of providers/planted wrote no ${missing}`);
    }
  });

  test("a TypeScript file or a symbolic link in the build output is refused, naming it", () => {
    for (const name of ["types.d.ts", "entry.mts", "entry.cts", "entry.ts"]) {
      const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false });
      write(path.join(buildDirectory, "dist", name), "export {};\n");
      expect(() =>
        writePublishedPackage({
          packageDirectory,
          buildDirectory,
          licenseFile,
          out,
          directory: "providers/planted",
          repositoryUrl: REPOSITORY_URL,
        }),
      ).toThrow(`dist/${name} is a TypeScript file`);
    }
    const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false });
    symlinkSync(path.join(buildDirectory, "dist", "index.mjs"), path.join(buildDirectory, "dist", "link.mjs"));
    expect(() =>
      writePublishedPackage({
        packageDirectory,
        buildDirectory,
        licenseFile,
        out,
        directory: "providers/planted",
        repositoryUrl: REPOSITORY_URL,
      }),
    ).toThrow("dist/link.mjs is a symbolic link");
  });

  test("an existing output directory is refused rather than merged into", () => {
    const { packageDirectory, buildDirectory, licenseFile, out } = planted({ native: false });
    mkdirSync(out);
    expect(() =>
      writePublishedPackage({
        packageDirectory,
        buildDirectory,
        licenseFile,
        out,
        directory: "providers/planted",
        repositoryUrl: REPOSITORY_URL,
      }),
    ).toThrow(`${out} already exists`);
    expect(existsSync(path.join(out, "package.json"))).toBe(false);
  });
});

describe("the guards before publish", () => {
  const native = providerManifest(true);

  test("checkOptionalDependencies passes the declared native set at its exact versions", () => {
    expect(() =>
      checkOptionalDependencies(
        { name: "p", optionalDependencies: { "@planted/other": "4.5.6", "planted-native": "1.2.3" } },
        native,
      ),
    ).not.toThrow();
    expect(() => checkOptionalDependencies({ name: "p" }, providerManifest(false))).not.toThrow();
  });

  test("checkOptionalDependencies refuses a missing, an extra and a mismatched optional dependency, naming each", () => {
    expect(() =>
      checkOptionalDependencies(
        { name: "p", optionalDependencies: { "planted-native": "^1.2.3", "left-pad": "1.0.0" } },
        native,
      ),
    ).toThrow(
      'p: optionalDependencies must equal runtime.native: "planted-native" is ^1.2.3, expected 1.2.3; "@planted/other" is missing (expected 4.5.6); "left-pad" is not a declared native package',
    );
    expect(() => checkOptionalDependencies({ name: "p", optionalDependencies: {} }, providerManifest(false))).toThrow(
      "p: optionalDependencies must be absent for a package without runtime.native",
    );
  });

  test("checkOptionalDependencies refuses every other dependency key, naming it", () => {
    for (const key of [
      "dependencies",
      "peerDependencies",
      "devDependencies",
      "bundleDependencies",
      "bundledDependencies",
    ]) {
      expect(() =>
        checkOptionalDependencies(
          { name: "p", [key]: {}, optionalDependencies: { "planted-native": "1.2.3", "@planted/other": "4.5.6" } },
          native,
        ),
      ).toThrow(`p: the published package.json has ${key}`);
    }
  });

  test("checkNoNativeFiles passes a file list without a declared native file and refuses one with, naming each", () => {
    expect(() =>
      checkNoNativeFiles("p", ["package.json", "dist/index.mjs", "dist/native/loader.cjs"], native),
    ).not.toThrow();
    expect(() =>
      checkNoNativeFiles(
        "p",
        ["package.json", "dist/native/linux-x64/planted.node", "dist/native/darwin-arm64/libplanted.dylib"],
        native,
      ),
    ).toThrow(
      "p: the tarball holds declared native files: dist/native/linux-x64/planted.node, dist/native/darwin-arm64/libplanted.dylib",
    );
  });
});
