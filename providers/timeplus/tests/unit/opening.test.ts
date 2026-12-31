/** What the open reads of the server and of the user, and what the cautions of Test Connection say. */
import { describe, expect, test } from "bun:test";
import { cautionsFor } from "../../src/cautions";
import type { Send, SettingsLevel } from "../../src/client";
import { TimeplusError } from "../../src/errors";
import { readFacts } from "../../src/opening";
import { captured, NEWEST, VERSIONS } from "../helpers/captures";
import { OPENING } from "../helpers/fake-server";

const answering = (row: readonly unknown[]): Send => {
  const meta = ["version", "level", "query_mode"].map((name) => ({ name, type: "string" }));
  return async () => ({ body: { meta, data: [row] }, bytes: 1 });
};
const failing =
  (error: Error): Send =>
  async () => {
    throw error;
  };

test.each(VERSIONS)("the facts of Proton %s", async (version) => {
  for (const [bare, level] of [
    [false, 0],
    [true, 1],
  ] as const) {
    const { text } = captured(version, OPENING, { bare });
    const send: Send = async () => ({ body: JSON.parse(text), bytes: 1 });
    // oxlint-disable-next-line no-await-in-loop -- one user after the other.
    expect(await readFacts(send, undefined)).toEqual({ version, level });
  }
});

describe("the open", () => {
  test("a user that may change nothing is refused where a read would wait for new rows", async () => {
    await expect(readFacts(answering(["3.0.33", 1, "streaming"]), undefined)).rejects.toMatchObject({
      kind: "config",
      message:
        "This user may change no setting, so on this port a read would wait for new rows without end. Use port 8123.",
    });
    expect(await readFacts(answering(["3.0.33", 1, "snapshot"]), undefined)).toMatchObject({ level: 1 });
    expect(await readFacts(answering(["3.0.33", 2, "streaming"]), undefined)).toMatchObject({ level: 2 });
  });

  test("a database that is not there is named, and only where the connection names one", async () => {
    const missing = new TimeplusError("query", "Database nowhere doesn't exist.", { code: 81 });
    await expect(readFacts(failing(missing), "nowhere")).rejects.toMatchObject({
      kind: "config",
      message: "There is no database nowhere.",
    });
    await expect(readFacts(failing(missing), undefined)).rejects.toBe(missing);
    const other = new TimeplusError("authentication", "No.", { code: 516 });
    await expect(readFacts(failing(other), "nowhere")).rejects.toBe(other);
  });

  test("a version of another form is not repeated, and an answer of another server is none", async () => {
    expect((await readFacts(answering(["<b>1</b>", 0, "table"]), undefined)).version).toBe("of an unknown version");
    expect((await readFacts(answering(["3.0.34-rc.0", 0, "table"]), undefined)).version).toBe("3.0.34-rc.0");
    for (const row of [
      [3, 0, "table"],
      ["3.0.33", 3, "table"],
      ["3.0.33", "0", "table"],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      await expect(readFacts(answering(row), undefined)).rejects.toThrow("The answer is not one of Timeplus Proton.");
    }
  });
});

describe("the cautions", () => {
  const ids = (version: string, level: SettingsLevel, signsIn: boolean, about: unknown) =>
    cautionsFor({ version, level }, signsIn, about).map(({ id }) => id);
  const OSS = { build: { edition: "oss" } };

  test("are none for a tested version and a user of its own", () => {
    for (const version of VERSIONS) expect(ids(version, 0, true, OSS)).toEqual([]);
    expect(ids(NEWEST, 2, true, undefined)).toEqual([]);
  });

  test("name another version, another edition, no sign-in, and a user that may change nothing", () => {
    expect(ids("3.1.0", 0, true, OSS)).toEqual(["version-not-tested"]);
    expect(ids(NEWEST, 0, true, { build: { edition: "enterprise" } })).toEqual(["edition-not-tested"]);
    expect(ids(NEWEST, 0, false, OSS)).toEqual(["no-password"]);
    expect(ids(NEWEST, 1, true, OSS)).toEqual(["settings-refused"]);
    expect(cautionsFor({ version: "3.1.0", level: 0 }, true, OSS)[0]?.text).toBe(
      "This server is Proton 3.1.0. The provider has been tested with 3.0.19 and 3.0.33.",
    );
  });
});
