/**
 * Every call Studio makes, over the answers each of the measured archives was captured to give. A request that was not
 * captured is answered with an error, so each test sees what the package really asks for.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ARCHIVES, capturedAnswers, capturedOf } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { type FakeServer, fakeServer } from "../helpers/fake-server";
import { openContext } from "../helpers/served";

const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const patientsOf = (rows: readonly Readonly<Record<string, unknown>>[] = []) =>
  rows.map(({ PatientID }) => PatientID).toSorted();

describe.each(ARCHIVES)("%s", (name) => {
  test("is read from its open to its close", async () => {
    const server = await fakeServer(capturedAnswers(name));
    servers.push(server);
    const connection = { authMethod: "none", user: "", password: "" };
    const told = await everyCall(openContext(server.port, { connection }));

    expect(told.description).toBe("DICOMweb");
    expect(told.cautions).toEqual([]);
    const { named, accented, reports, several, series, instances, metadata, nobody } = told.rows;
    expect(patientsOf(named)).toEqual(["MR-5"]);
    expect(accented).toMatchObject([{ PatientName: "Müller^Jörg", StudyDate: "20260311" }]);
    expect(reports).toMatchObject([{ SeriesInstanceUID: "2.25.7000.5.2", Modality: "SR" }]);
    expect(patientsOf(several)).toEqual(["MR-1", "MR-4"]);
    expect(several?.map(({ PatientName }) => PatientName)).toContain("Yamada^Tarou=山田^太郎=やまだ^たろう");
    expect(series?.map(({ SeriesInstanceUID }) => SeriesInstanceUID).toSorted()).toEqual([
      "2.25.7000.1.1",
      "2.25.7000.1.2",
    ]);
    expect(instances).toHaveLength(3);
    expect(metadata).toMatchObject([
      {
        StudyInstanceUID: "2.25.7000.1",
        SeriesInstanceUID: "2.25.7000.1.1",
        SOPInstanceUID: "2.25.7000.1.1.1",
        PatientBirthDate: "19630712",
        ReferencedImageSequence: [{ ReferencedSOPInstanceUID: "2.25.1" }, { ReferencedSOPInstanceUID: "2.25.2" }],
        "00091001": { Value: ["a private text"] },
      },
    ]);
    expect(nobody).toEqual([]);
    const [first = [], second = []] = told.pages;
    expect([first.length, second.length]).toEqual([3, 3]);
    expect(new Set(patientsOf([...first, ...second])).size).toBe(5);
    expect(told.refused).toBe("No study with this UID, or this sign-in may not see it.");
    // Nothing was asked for that was not captured, and the whole capture was asked for.
    expect(new Set(server.asked())).toEqual(new Set(capturedOf(name).map(({ target }) => target)));
  });
});
