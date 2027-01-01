/** What Test Connection says of a connection that works. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { RED, refused, scripted } from "../helpers/scripted";

const STREAMS = { streams: [{ id: "6b371bce449fd658c3ae41f6", title: "Shop", disabled: false }] };
const check = (version: string, answers: Parameters<typeof scripted>[0] = {}) =>
  checkCautions(scripted({ streams: STREAMS, ...answers }).send, version);

test("nothing of a tested version with a stream", async () => {
  for (const version of ["6.0.14", "6.3.1", "7.2.3", "7.3.0-rc.1"]) {
    // oxlint-disable-next-line no-await-in-loop -- one version at a time, so a failure names it.
    expect(await check(version)).toEqual([]);
  }
});

test("a version nobody tried", async () => {
  for (const version of ["5.2.12", "8.0.0", "60.1.0"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await check(version)).toEqual([
      {
        id: "version-not-tested",
        text: `This server is Graylog ${version}. The provider was tried with Graylog 6.0 and 7.2.`,
      },
    ]);
  }
});

test("a sign-in that may read no stream, whose every query is refused", async () => {
  expect(await check("7.2.3", { streams: { streams: [] } })).toEqual([
    {
      id: "nothing-there",
      text: "This sign-in may read no stream. Ask for a stream to be shared with it.",
    },
  ]);
});

test("a storage that does not answer whole, and not one that is not told", async () => {
  expect((await check("7.2.3", { storage: RED })).map(({ id }) => id)).toEqual(["storage-red"]);
  expect(await check("7.2.3", { storage: refused(403, "storage") })).toEqual([]);
});

test("streams that may not be listed", async () => {
  expect(await check("7.2.3", { streams: refused(403, "streams") })).toEqual([
    { id: "tree-refused", text: "This sign-in may not list streams. The tree stays empty here." },
  ]);
});

test("a failure is one", async () => {
  await expect(check("7.2.3", { streams: refused(500, "streams") })).rejects.toMatchObject({ kind: "database" });
});
