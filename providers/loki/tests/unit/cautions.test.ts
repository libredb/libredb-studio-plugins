/** What Test Connection says of a connection that works. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { refused, scripted } from "../helpers/scripted";

const ids = async (version: string | undefined, labels: unknown = ["app"]) =>
  (await checkCautions(scripted({ labels }).send, version)).map(({ id }) => id);

test("nothing of a tested version with a line, or of a version nobody states", async () => {
  for (const version of ["3.0.0", "3.7.11", "3.9.0-rc.1", undefined]) {
    // oxlint-disable-next-line no-await-in-loop -- one version at a time, so a failure names it.
    expect(await ids(version)).toEqual([]);
  }
});

test("a version nobody tried", async () => {
  for (const version of ["2.9.17", "4.0.0", "30.1", "main-abc"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await ids(version)).toEqual(["version-not-tested"]);
  }
  expect((await checkCautions(scripted({ labels: ["app"] }).send, "2.9.17"))[0]?.text).toBe(
    "This server is Loki 2.9.17. The provider was tried with Loki 3.0 and 3.7.",
  );
});

test("a tenant without a label, which an unknown one looks like", async () => {
  expect(await checkCautions(scripted({ labels: undefined }).send, "2.0")).toEqual([
    { id: "version-not-tested", text: "This server is Loki 2.0. The provider was tried with Loki 3.0 and 3.7." },
    {
      id: "nothing-there",
      text: "This server shows no label in the last 24 hours. An unknown tenant answers the same: check Tenant.",
    },
  ]);
});

test("a server that lets nobody read a day at once, since the tree stays empty there", async () => {
  const text = "the query time range exceeds the limit (query length: 24h0m0s, limit: 2h)";
  expect(await checkCautions(scripted({ labels: refused(400, "labels", text) }).send, "3.7.11")).toEqual([
    { id: "tree-refused", text: `${text}. The tree reads the last 24 hours, so it stays empty here.` },
  ]);
});

test("more labels than the tree lists", async () => {
  const labels = Array.from({ length: 10_001 }, (_, at) => `l${at}`);
  expect(await checkCautions(scripted({ labels }).send, "3.7.11")).toEqual([
    {
      id: "tree-refused",
      text: "This tenant has more than 10,000 labels, more than the tree lists. The tree reads the last 24 hours, so it stays empty here.",
    },
  ]);
});

test("a failure is one", async () => {
  await expect(checkCautions(scripted({ labels: refused(500, "labels") }).send, "3")).rejects.toMatchObject({
    kind: "database",
  });
});
