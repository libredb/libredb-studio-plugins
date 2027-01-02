/** The one question of an open, the health and the test of a connection, and what each answer to it says. */
import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { DicomwebError, notAskedFor } from "../../src/errors";
import { readHealth } from "../../src/monitoring";
import { askTrial } from "../../src/opening";
import { study } from "../helpers/elements";
import { refusedWith, scripted } from "../helpers/scripted";

test("it is a search for a study that does not exist, and nothing else is asked", async () => {
  const archive = scripted([], []);
  expect(await askTrial(archive.send)).toEqual({ passesOver: false });
  expect(await readHealth(archive.send)).toMatchObject({ description: "DICOMweb", roundTripMs: expect.any(Number) });
  const trial = { route: "studies", query: "StudyInstanceUID=2.25.0&limit=1" } as const;
  expect(archive.asked).toEqual([trial, trial]);
});

test("an archive that answers a study all the same is open, and the test of its connection says so", async () => {
  const opened = await askTrial(scripted([study(1)]).send);
  expect(opened).toEqual({ passesOver: true });
  expect(checkCautions(opened)).toEqual([
    {
      id: "passes-over-filters",
      text: "This archive answered a study to a search for one that does not exist, so it passes over that filter. The package checks the rows of each answer, and not every difference can be told.",
    },
  ]);
  expect(checkCautions({ passesOver: false })).toEqual([]);
});

describe("a failure", () => {
  const NOBODY = "No DICOMweb archive answers at this address. Check Host, Port and Base path.";
  const failure = async (error: Error): Promise<unknown> =>
    askTrial(scripted(error).send).catch((thrown: unknown) => thrown);

  test.each([400, 404, 405, 406, 410, 422])("of %d is another service's", async (status) => {
    expect(await failure(refusedWith(status))).toMatchObject({ kind: "connection", message: NOBODY });
  });

  test("of an answer that is no list is another service's", async () => {
    expect(await failure(notAskedFor("No list.", { status: 200 }))).toMatchObject({ message: NOBODY });
  });

  test.each([401, 403, 429, 500, 503])("of %d is the archive's own", async (status) => {
    const error = refusedWith(status);
    expect(await failure(error)).toBe(error);
  });

  test("without an answer stays what it is", async () => {
    const error = new DicomwebError("timeout", "late");
    expect(await failure(error)).toBe(error);
  });
});
