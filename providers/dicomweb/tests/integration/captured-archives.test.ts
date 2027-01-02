/**
 * Every call Studio makes, over the answers each of the measured archives was captured to give. A request that was not
 * captured is answered with an error, so each test sees what the package really asks for.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ARCHIVES, capturedAnswers, type Captured, capturedOf, OTHERS } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { ANY, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";
import { callContext, openContext, refusalOf, served } from "../helpers/served";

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

const TRIAL = "GET /dicom-web/studies?StudyInstanceUID=2.25.0&limit=1";

/** A server with one answer to everything but the trial of an open, which gets `trial`. */
async function answering(answer: Captured, trial: Handler = answer): Promise<FakeServer> {
  const server = await fakeServer({ [TRIAL]: trial, [ANY]: answer });
  servers.push(server);
  return server;
}

test("an address where another interface of an archive answers is refused", async () => {
  const others = OTHERS.filter(({ status }) => status === 200);
  expect(others).toHaveLength(6);
  const told = others.map(async (other) => {
    const { port } = await answering(other);
    return (await refusalOf(served().open(openContext(port)))).message;
  });
  expect(new Set(await Promise.all(told))).toEqual(
    new Set(["No DICOMweb archive answers at this address. Check Host, Port and Base path."]),
  );
});

test("a refusal of an archive is told in its words, without the value that was searched for", async () => {
  const refusals = OTHERS.filter(({ status }) => status !== 200);
  expect(refusals).toHaveLength(16);
  const told = refusals.map(async (refusal) => {
    const { port } = await answering(refusal, { status: 204, body: "" });
    const record = served();
    const { handle } = await record.open(openContext(port));
    const page = { limit: 501, offset: 0 };
    const search = { statement: "GET /studies?PatientID=perhaps", page };
    const { message } = await refusalOf(record.console.execute(handle, search, callContext()));
    await record.close(handle, callContext());
    return message;
  });
  expect([...new Set(await Promise.all(told))].toSorted()).toEqual([
    "The archive answered 406: Not accepted instances present.",
    "The archive answered 406: it gave no reason.",
    "The archive has no such search, or nothing with the UID of this path.",
    "The archive refused the search: Bad file format.",
    "The archive refused the search: Not a proper value for fuzzy matching (true or false): [value].",
    "The archive refused the search: Parameter out of range.",
    "The archive refused the search: expecting 'Accept: multipart/related' HTTP header.",
    "The archive refused the search: it gave no reason.",
  ]);
});
