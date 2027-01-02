/**
 * Every call Studio makes, over the answers each of the measured servers was captured to give. A request that was not
 * captured is answered with an error, so each test sees what the package really asks for.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { capturedAnswers, capturedOf, SERVERS } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { type FakeServer, fakeServer } from "../helpers/fake-server";
import { openContext } from "../helpers/served";

const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const PRODUCTS: Readonly<Record<string, string>> = {
  "hapi-fhir-9.0.0-r4.0.1": "HAPI FHIR Server 9.0.0 (FHIR 4.0.1)",
  "hapi-fhir-9.0.0-r4.3.0": "HAPI FHIR Server 9.0.0 (FHIR 4.3.0)",
  "hapi-fhir-9.0.0-r5.0.0": "HAPI FHIR Server 9.0.0 (FHIR 5.0.0)",
  "blaze-1.14.1": "Blaze 1.14.1 (FHIR 4.0.1)",
  "medplum-5.3.1": "medplum 5.3.1-c3d437e (FHIR 4.0.1)",
};
const idsOf = (rows: readonly Readonly<Record<string, unknown>>[] = []) => rows.map(({ id }) => id);

describe.each(SERVERS)("%s", (name) => {
  test("is read from its open to its close", async () => {
    const server = await fakeServer(capturedAnswers(name));
    servers.push(server);
    const connection = { apiPath: name.startsWith("medplum") ? "/fhir/R4" : "/fhir", authMethod: "none" };
    const told = await everyCall(openContext(server.port, { connection: { ...connection, user: "", password: "" } }));

    expect([told.serverVersion, told.description]).toEqual([PRODUCTS[name], PRODUCTS[name]] as never);
    expect(told.cautions).toEqual([]);
    expect(told.parts).toHaveLength(1);
    const { patients, named, included, counted, record, numbered, history, ofDeleted } = told.rows;
    expect(idsOf(patients).toSorted()).toEqual(["p1", "p2", "p3"]);
    expect(idsOf(named)).toEqual(["p1", "p3"]);
    expect(included).toMatchObject([
      { resourceType: "Observation", id: "s1" },
      { _searchMode: "include", resourceType: "Patient", id: "p1" },
    ]);
    expect(counted).toEqual([{ total: 1_500 }]);
    expect(record).toMatchObject([{ id: "p1", birthDate: "1961-05-17", gender: "female" }]);
    expect(JSON.stringify(numbered)).toContain(name.startsWith("medplum") ? "6.3" : "6.30");
    expect(history).toMatchObject([{ id: "p2", active: true }, { id: "p2" }]);
    expect(ofDeleted).toMatchObject([{ change: "deleted" }, { id: "gone" }]);
    expect(told.version).toMatchObject([{ id: "p2", birthDate: "1962" }]);
    expect(told.version[0]).not.toHaveProperty("active");
    const [first = [], second = []] = told.pages.map(idsOf);
    expect([first.length, second.length, new Set([...first, ...second]).size]).toEqual([3, 3, 5]);
    expect(told.refused).toEqual([
      "This record was deleted. GET Patient/gone/_history shows its versions.",
      "No record Patient/nobody, or this sign-in may not see it.",
      expect.stringMatching(/^The server refused the search: /),
    ]);
    expect(told.refused.join()).not.toContain("1961-17-05");
    // Nothing was asked for that was not captured, and the whole capture was asked for.
    expect(server.requests.map(({ target, text }) => [target, text])).toEqual(
      capturedOf(name).map(({ target, request = "" }) => [target, request]),
    );
  });
});
