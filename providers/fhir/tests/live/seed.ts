/**
 * The live check's records, all made up: a patient of every shape the package shows in a short form, two with a date of
 * birth that is not whole, one that is deleted again, observations enough for pages, and one of each of a few other
 * kinds. A server that gives the ids itself is filled by a request that names each record with an id of its own.
 */
import { createHash } from "node:crypto";
import { ask, must, type Server } from "./stack";

const LOINC = "http://loinc.org";
const UNITS = "http://unitsofmeasure.org";
/** The observations that are of a kind, more than one page of Studio's and of each server's own. */
export const PULSES = 1_500;
/** What a number is written as, to keep a digit JavaScript would drop. */
const exact = (digits: string) => `@${digits}@`;

interface Made {
  readonly resourceType: string;
  readonly id: string;
  readonly [element: string]: unknown;
}

const PATIENTS: readonly Made[] = [
  {
    resourceType: "Patient",
    id: "p1",
    active: true,
    gender: "female",
    birthDate: "1961-05-17",
    text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><b>Testa</b></div>' },
    identifier: [{ use: "official", system: "http://example.test/mrn", value: "MRN-0001", type: { text: "Number" } }],
    name: [
      { use: "official", family: "Testa", given: ["Anna", "Maria"], prefix: ["Dr."] },
      { use: "maiden", family: "Muster" },
    ],
    telecom: [
      { system: "phone", value: "+00 555 0101", use: "home" },
      { system: "email", value: "anna@example.test" },
    ],
    address: [{ line: ["1 Example Street"], city: "Testville", postalCode: "00001", country: "ZZ" }],
    contact: [{ relationship: [{ text: "sister" }], name: { family: "Testa", given: ["Berta"] } }],
    extension: [{ url: "http://example.test/fhir/StructureDefinition/note", valueString: "made up" }],
    contained: [{ resourceType: "Organization", id: "org", name: "Contained Clinic" }],
    managingOrganization: { reference: "#org" },
  },
  { resourceType: "Patient", id: "p2", gender: "male", birthDate: "1962", name: [{ text: "Bert Beispiel" }] },
  {
    resourceType: "Patient",
    id: "p3",
    gender: "male",
    birthDate: "1963-07",
    name: [{ family: "Testa", given: ["Carl"] }],
    deceasedBoolean: false,
  },
  { resourceType: "Patient", id: "gone", gender: "other" },
  { resourceType: "Organization", id: "g1", name: "Made-up Clinic" },
];

const pulse = (at: number): Made => ({
  resourceType: "Observation",
  id: `o${at}`,
  status: "final",
  code: { coding: [{ system: LOINC, code: "8867-4", display: "Heart rate" }] },
  subject: { reference: `Patient/p${(at % 3) + 1}` },
  effectiveDateTime: `2026-12-${String(((at - 1) % 28) + 1).padStart(2, "0")}T08:00:00Z`,
  valueQuantity: { value: 60 + (at % 60), unit: "/min", system: UNITS, code: "/min" },
});

const others = (isFive: boolean): readonly Made[] => [
  {
    resourceType: "Observation",
    id: "s1",
    status: "amended",
    code: { text: "Potassium" },
    subject: { reference: "Patient/p1" },
    effectivePeriod: { start: "2026-12-01", end: "2026-12-02" },
    valueQuantity: { value: exact("6.30"), comparator: "<", unit: "mmol/L" },
  },
  {
    resourceType: "Observation",
    id: "s2",
    status: "amended",
    code: { text: "Blood pressure" },
    subject: { reference: "Patient/p1" },
    component: [
      { code: { coding: [{ system: LOINC, code: "8480-6" }] }, valueQuantity: { value: 120, unit: "mmHg" } },
      { code: { coding: [{ system: LOINC, code: "8462-4" }] }, valueQuantity: { value: 80, unit: "mmHg" } },
    ],
  },
  { resourceType: "Observation", id: "s3", status: "amended", code: { text: "Free text" }, valueString: "a note" },
  {
    resourceType: "Encounter",
    id: "e1",
    status: isFive ? "completed" : "finished",
    class: isFive
      ? [{ coding: [{ code: "AMB" }] }]
      : { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB" },
    subject: { reference: "Patient/p1" },
  },
  {
    resourceType: "DocumentReference",
    id: "d1",
    status: "current",
    subject: { reference: "Patient/p1" },
    content: [{ attachment: { contentType: "text/plain", title: "note", data: "bWFkZSB1cCEh".repeat(200) } }],
  },
];

const nameOf = ({ resourceType, id }: Made): string => `${resourceType}/${id}`;

/** An id of the form a request may name a record by that has none yet. */
function placeholder(name: string): string {
  const hash = createHash("sha256").update(name).digest("hex");
  return `urn:uuid:${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Fills the server, and answers each record's place on it by its name here. */
export async function seed(server: Server): Promise<Readonly<Record<string, string>>> {
  const ids: Record<string, string> = {};
  const givesIds = server.mode === "medplum";

  const load = async (records: readonly Made[]): Promise<void> => {
    const entry = records.map((record) => {
      const { id: _, ...rest } = record;
      return givesIds
        ? {
            fullUrl: placeholder(nameOf(record)),
            resource: rest,
            request: { method: "POST", url: record.resourceType },
          }
        : { resource: record, request: { method: "PUT", url: nameOf(record) } };
    });
    let body = JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }).replaceAll(/"@|@"/g, "");
    if (givesIds) {
      body = body.replaceAll(
        /"reference":"(Patient\/\w+)"/g,
        (_, name: string) => `"reference":"${ids[name] ?? placeholder(name)}"`,
      );
    }
    const answer = await must(ask(server, "", { body }));
    for (const [at, record] of records.entries()) {
      const [, id] = /\/([^/]+)(?:\/_history\/[^/]+)?$/.exec(answer.entry[at].response.location ?? "") ?? [];
      ids[nameOf(record)] = `${record.resourceType}/${givesIds ? id : record.id}`;
    }
  };

  await load(PATIENTS);
  const pulses = Array.from({ length: PULSES }, (_, at) => pulse(at + 1));
  // oxlint-disable-next-line no-await-in-loop -- one request at a time, so a small server keeps up.
  for (let at = 0; at < PULSES; at += 100) await load(pulses.slice(at, at + 100));
  await load(others(server.mode === "hapi-5.0.0"));
  // A record with a second version, and one that is there no longer.
  const second = ids["Patient/p2"] as string;
  const { meta: _, ...record } = await must(ask(server, `/${second}`));
  await must(ask(server, `/${second}`, { method: "PUT", body: { ...record, active: true } }));
  const deleted = await ask(server, `/${ids["Patient/gone"]}`, { method: "DELETE" });
  if (!deleted.ok) throw new Error(`the record was not deleted: ${deleted.status}`);
  return ids;
}
