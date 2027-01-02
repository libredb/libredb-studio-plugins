/**
 * What a provider version needs of the Studio that installs it (scripts/release/needs.ts): the file `needs.json` with
 * its strict reader, and how the release works a need out from the released SDKs, over planted SDKs, packages and
 * sources, and over the repository's own SDK.
 */
import { describe, expect, test } from "bun:test";
import { NEEDS_BASELINE, type Needs, needsText, nextNeeds, readNeeds } from "../../release/needs";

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
