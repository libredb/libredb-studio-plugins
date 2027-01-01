/** What Test Connection says of a connection that works. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { listed, refused, scripted } from "../helpers/scripted";

const TREE = { fields: listed("app") };
const ids = async (version: string | undefined) =>
  (await checkCautions(scripted(TREE).send, version)).map(({ id }) => id);

test("nothing of a version 1 with a line, or of a version nobody states", async () => {
  for (const version of ["1.40.0", "1.57.0", "1.60.0-rc1", undefined]) {
    // oxlint-disable-next-line no-await-in-loop -- one version at a time, so a failure names it.
    expect(await ids(version)).toEqual([]);
  }
});

test("a version nobody tried", async () => {
  for (const version of ["2.0.0", "10.1.0"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await ids(version)).toEqual(["version-not-tested"]);
  }
  expect((await checkCautions(scripted(TREE).send, "2.0.0"))[0]?.text).toBe(
    "This server is VictoriaLogs 2.0.0. The provider was tried with VictoriaLogs 1.40 and 1.57.",
  );
});

test("a tenant without a stream field, which an unknown one looks like", async () => {
  expect(await checkCautions(scripted({ fields: listed("") }).send, "1.57.0")).toEqual([
    {
      id: "nothing-there",
      text: "This server shows no stream field in the last 24 hours. An unknown tenant answers the same: check Tenant.",
    },
  ]);
});

test("a server that lets nobody read a day at once, since the tree stays empty there", async () => {
  const text =
    "too big time range selected: [2026-12-30T00:00:00Z, 2026-12-31T00:00:00Z]; it cannot exceed -search.maxQueryTimeRange=2h; x";
  expect(await checkCautions(scripted({ fields: refused(400, "fields", text) }).send, "1.57.0")).toEqual([
    {
      id: "tree-refused",
      text: "too big time range selected: [2026-12-30T00:00:00Z, 2026-12-31T00:00:00Z]. The tree reads the last 24 hours, so it stays empty here.",
    },
  ]);
});

test("a part of the storage that is gone", async () => {
  const fields = refused(502, "fields", 'cannot connect to storage node at "http://a:1/"');
  expect(await checkCautions(scripted({ fields }).send, "1.57.0")).toMatchObject([{ id: "tree-refused" }]);
});

test("more stream fields than the tree lists", async () => {
  const fields = listed(...Array.from({ length: 10_001 }, (_, at) => `l${at}`));
  expect(await checkCautions(scripted({ fields }).send, "1.57.0")).toEqual([
    {
      id: "tree-refused",
      text: "This tenant has more than 10,000 stream fields, more than the tree lists. The tree reads the last 24 hours, so it stays empty here.",
    },
  ]);
});

test("a failure is one", async () => {
  await expect(checkCautions(scripted({ fields: refused(500, "fields") }).send, "1.57.0")).rejects.toMatchObject({
    kind: "database",
  });
});
