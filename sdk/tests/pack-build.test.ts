/**
 * The build of `bun run pack` (`stageSdk` of scripts/pack.ts), run in this process with a bundler plugin beside its own
 * that plants what a build can do: leave a declaration out, warn, or resolve its entries late. The tarball of an
 * undisturbed build is tested in tests/pack.test.ts.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Rolldown } from "tsdown";
import { SDK_DIRECTORY, stageSdk } from "../scripts/pack";

const TEST_TIMEOUT_MS = 120_000;
const temp = mkdtempSync(path.join(realpathSync(tmpdir()), "provider-sdk-pack-build-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

/** Two entries that src/index.ts re-exports, so the build can reach them as imports before it reaches them as entries. */
const REEXPORTED_ENTRIES = ["src/values/index.ts", "src/plan/index.ts"].map((file) => path.join(SDK_DIRECTORY, file));

/**
 * Holds the entry resolution of the re-exported entries until each was transformed as an import of another module. The
 * bundler resolves its entries concurrently and can reach this order by itself; an entry no import reaches fails here.
 */
function lateEntries(): Rolldown.Plugin {
  let transformed = new Map<string, PromiseWithResolvers<void>>();
  return {
    name: "late-entries",
    buildStart() {
      transformed = new Map(REEXPORTED_ENTRIES.map((file) => [file, Promise.withResolvers<void>()]));
    },
    resolveId: {
      order: "pre",
      async handler(source, importer, { isEntry }) {
        const held = isEntry && importer === undefined ? transformed.get(path.resolve(source)) : undefined;
        if (held === undefined) return null;
        const late = Promise.withResolvers<never>();
        const timer = setTimeout(() => late.reject(new Error(`no import reached ${source}`)), 20_000);
        await Promise.race([held.promise, late.promise]).finally(() => clearTimeout(timer));
        return null;
      },
    },
    transform: {
      order: "post",
      handler(_code, id) {
        transformed.get(path.resolve(id))?.resolve();
        return null;
      },
    },
  };
}

describe("the SDK's build", () => {
  test(
    "a build that leaves a declaration out is refused with the file's name and what the build logged",
    async () => {
      const dropped = "values/index.d.ts";
      const refusal = await stageSdk(path.join(temp, "dropped"), [
        {
          name: "drop-declaration",
          generateBundle(_options, bundle) {
            if (!(dropped in bundle)) return;
            delete bundle[dropped];
            this.warn("planted: the declaration was dropped");
          },
        },
      ]).then(
        () => "",
        (error: Error) => error.message,
      );

      expect(refusal).toStartWith(
        `the built package lacks exports["./values"].types ./dist/${dropped}\nThe build logged:\n`,
      );
      // The bundler's own log, by way of the planted plugin, and tsdown's.
      expect(refusal).toMatch(/^warn: .*planted: the declaration was dropped/m);
      expect(refusal).toMatch(/^info: .*typescript@/m);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a complete build that warned prints nothing",
    async () => {
      const spies = (["debug", "error", "info", "log", "warn"] as const).map((method) =>
        spyOn(console, method).mockImplementation(() => {}),
      );
      let warned = 0;
      let printed: unknown[];
      try {
        await stageSdk(path.join(temp, "warned"), [
          {
            name: "warn",
            buildStart() {
              warned += 1;
              this.warn("planted: a warning");
            },
          },
        ]);
        printed = spies.flatMap((spy) => spy.mock.calls);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }

      expect(warned).toBeGreaterThan(0);
      expect(printed).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an entry another entry imports before its own resolution ends keeps its declaration",
    async () => {
      await stageSdk(path.join(temp, "late"), [lateEntries()]);
    },
    TEST_TIMEOUT_MS,
  );
});
