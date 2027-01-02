/** What is kept of a server's description, and which servers are refused by it. */
import { describe, expect, test } from "bun:test";
import { readDescription } from "../../src/description";
import { answerOf, described, statement } from "../helpers/descriptions";

describe("a description", () => {
  test("names the product, its version and the version of the standard", () => {
    expect(described().version).toBe("Test Server 1.2 (FHIR 4.0.1)");
    expect(described({ software: { name: "Plain" } }).version).toBe("Plain (FHIR 4.0.1)");
    expect(described({ software: 1 }).version).toBe("FHIR server (FHIR 4.0.1)");
  });

  test("gives each kind its filters, and the common ones beside them", () => {
    const { kinds } = described();
    const patient = kinds.get("Patient");
    expect(patient?.filters.get("birthdate")).toBe("date");
    expect(patient?.all.get("_lastUpdated")).toBe("date");
    expect(patient?.filters.has("_lastUpdated")).toBe(false);
  });

  test("lists a filter of the whole server with each kind, and no parameter of the answer as a filter", () => {
    const body = statement({ kinds: { Basic: { _count: "number", _has: "string", code: "token" } } });
    Object.assign(body.rest[0] as object, { searchParam: [{ name: "everywhere", type: "string" }] });
    const { kinds } = readDescription(answerOf(body), (text) => text);
    expect([...(kinds.get("Basic")?.filters ?? [])]).toEqual([
      ["everywhere", "string"],
      ["code", "token"],
    ]);
  });

  test("lists no filter that a search is refused for, so the editor offers none", () => {
    const { kinds } = described({ kinds: { Basic: { _filter: "string", _text: "string", code: "token" } } });
    expect([...(kinds.get("Basic")?.filters.keys() ?? [])]).toEqual(["code"]);
  });

  test("gives no filter whose name or type is none, which would stand in the editor", () => {
    const filters = { "a\nDELETE Patient": "string", code: "token\nDELETE Patient", "a.b": "string", status: "token" };
    expect([
      ...(described({ kinds: { Basic: filters } })
        .kinds.get("Basic")
        ?.filters.keys() ?? []),
    ]).toEqual(["status"]);
  });

  test("is no other answer", () => {
    for (const body of [
      { resourceType: "Patient", fhirVersion: "4.0.1" },
      { resourceType: "CapabilityStatement" },
      [],
    ]) {
      expect(() => readDescription(answerOf(body), (text) => text)).toThrow("No FHIR server answers at this address.");
    }
  });

  test("leaves a kind without a search out of the tree, and keeps it to be read", () => {
    const { searchable, kinds } = described({ interactions: { Basic: ["read"] } });
    expect(searchable).toEqual(["Observation", "Organization", "Patient"]);
    expect(kinds.has("Basic")).toBe(true);
  });

  test("that states a search of no kind lists every one", () => {
    const interactions = Object.fromEntries(
      ["Patient", "Observation", "Organization", "Basic"].map((k) => [k, ["read"]]),
    );
    expect(described({ interactions }).searchable).toHaveLength(4);
  });

  test.each(["4.0.1", "4.3.0", "5.0.0"])("of %s is read", (version) => {
    expect(described({ version }).version).toContain(version);
  });

  test.each(["3.0.2", "1.0.2", "6.0.0", "4.1.0"])("of %s is refused with both versions", (version) => {
    expect(() => described({ version })).toThrow(
      `This server speaks FHIR ${version}. The package reads 4.0.1, 4.3.0 and 5.0.0.`,
    );
  });

  test("without a kind is refused", () => {
    expect(() => described({ kinds: {} })).toThrow("This server states no kind of record.");
    expect(() => described({ kinds: { "../keys": {} } })).toThrow("This server states no kind of record.");
  });
});
