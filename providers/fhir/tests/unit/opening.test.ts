/**
 * What the calls around a search ask for: the exact requests of an open, a health check and a Test Connection, which are
 * the proof that none of them shows or asks for a record.
 */
import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { readHealth } from "../../src/monitoring";
import { countObjects, describeObject, describeObjects, listObjects } from "../../src/objects";
import { openServer, triedKind } from "../../src/opening";
import { readSource } from "../../src/source";
import { searchset } from "../helpers/bundles";
import { described, statement } from "../helpers/descriptions";
import { refusedWith, scripted } from "../helpers/scripted";

const quotes = (text: string) => text;
const COUNT = { route: "search", kind: "Organization", form: "_summary=count" } as const;
const COUNTED = searchset({ total: 3 });

describe("an open", () => {
  test("asks for the description and a number of records of no patient", async () => {
    const { send, asked } = scripted(statement(), COUNTED);
    const opened = await openServer(send, quotes);
    expect(asked).toEqual([{ route: "description" }, COUNT]);
    expect([opened.tried, opened.trial]).toEqual(["Organization", { took: "count" }]);
  });

  test("counts a kind that is not of patients where there is one", () => {
    const kinds = { Patient: {}, Observation: { patient: "reference" }, Basic: {} };
    expect(triedKind(described({ kinds: { ...kinds, ValueSet: {}, Practitioner: {} } }))).toBe("Practitioner");
    expect(triedKind(described({ kinds: { ...kinds, ValueSet: {} } }))).toBe("ValueSet");
    expect(triedKind(described({ kinds }))).toBe("Basic");
    expect(triedKind(described({ kinds: { Patient: {} } }))).toBe("Patient");
    expect(
      triedKind(described({ kinds: { Organization: {}, Basic: {} }, interactions: { Organization: ["read"] } })),
    ).toBe("Basic");
  });

  test.each([
    [403, undefined, { took: "sign-in" }],
    [400, "needs a filter", { took: "no-count", said: "needs a filter" }],
    [422, "needs a filter", { took: "no-count", said: "needs a filter" }],
  ] as const)("a count refused with %d and %p took the sign-in", async (status, said, trial) => {
    const { send } = scripted(statement(), refusedWith(status, said));
    expect((await openServer(send, quotes)).trial).toEqual(trial);
  });

  test.each([
    [400, undefined, "refused with 400"],
    [401, "no", "refused with 401"],
    [404, "no", "This server does not take a search as POST"],
    [405, undefined, "This server does not take a search as POST"],
    [501, undefined, "This server does not take a search as POST"],
    [500, "no", "refused with 500"],
  ] as const)("a count refused with %d and %p fails it", async (status, said, sentence) => {
    const { send } = scripted(statement(), refusedWith(status, said));
    await expect(openServer(send, quotes)).rejects.toThrow(sentence);
  });

  test("a count that is answered with something else fails it", async () => {
    const { send } = scripted(statement(), { resourceType: "Patient" });
    await expect(openServer(send, quotes)).rejects.toThrow("is not the result of a search");
  });
});

test("health asks for the number once more, and shows the product alone", async () => {
  const description = described();
  const { send, asked } = scripted(COUNTED, refusedWith(403), refusedWith(400, "needs a filter"), refusedWith(401));
  const opened = { description, tried: "Organization", trial: { took: "count" } } as const;
  for (let time = 0; time < 3; time += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one answer of the script after another.
    expect(await readHealth(send, opened)).toMatchObject({
      description: "Test Server 1.2 (FHIR 4.0.1)",
      databaseSize: "N/A",
    });
  }
  await expect(readHealth(send, opened)).rejects.toThrow("refused with 401");
  expect(asked).toEqual([COUNT, COUNT, COUNT, COUNT]);
});

describe("Test Connection", () => {
  const opened = { description: described(), tried: "Organization" };
  const PROBE = { ...COUNT, form: "libredb-unknown-filter=1&_summary=count" };

  test("says nothing of a server that refuses a filter it does not know", async () => {
    for (const status of [400, 422]) {
      const { send, asked } = scripted(refusedWith(status, "unknown"));
      // oxlint-disable-next-line no-await-in-loop -- one answer after another.
      expect(await checkCautions(send, { ...opened, trial: { took: "count" } })).toEqual([]);
      expect(asked).toEqual([PROBE]);
    }
  });

  test("says that a server passes over one", async () => {
    const { send } = scripted(COUNTED);
    const [caution, ...others] = await checkCautions(send, { ...opened, trial: { took: "count" } });
    expect(others).toEqual([]);
    expect(caution?.id).toBe("passes-over-filters");
    expect(caution?.text).toStartWith(
      "This server passes over a filter it does not know, although it is asked not to.",
    );
  });

  test("says that the sign-in sees a part, and asks nothing more", async () => {
    const { send, asked } = scripted();
    const [caution] = await checkCautions(send, { ...opened, trial: { took: "sign-in" } });
    expect(caution?.id).toBe("partial-sign-in");
    expect(caution?.text).toStartWith(
      "This sign-in may not search Organization, so it may see a part of the kinds only.",
    );
    expect(asked).toEqual([]);
  });

  test("says that the server refused to count", async () => {
    const { send } = scripted(refusedWith(400, "unknown"));
    const cautions = await checkCautions(send, { ...opened, trial: { took: "no-count", said: "needs a filter" } });
    expect(cautions).toEqual([
      {
        id: "count-refused",
        text: "This server refused to count Organization without a filter: needs a filter. It took the sign-in.",
      },
    ]);
  });
});

describe("the tree", () => {
  const description = described();

  test("lists the kinds that can be searched, with their filters in the place of columns", () => {
    expect(countObjects(description)).toEqual({ resource: { count: 4 } });
    expect(listObjects(description).map(({ name }) => name)).toEqual([
      "Basic",
      "Observation",
      "Organization",
      "Patient",
    ]);
    const { columns } = describeObject(["Patient"], description);
    expect(columns).toContainEqual({
      name: "birthdate",
      type: "date",
      nullable: true,
      isPrimary: false,
      projectable: false,
    });
    expect(columns.map(({ name }) => name)).toContain("_lastUpdated");
  });

  test("describes many at once, and says where it stopped", () => {
    expect(describeObjects(description).details).toHaveLength(4);
    expect(describeObjects(description).truncated).toBeUndefined();
    expect(describeObjects(description, 2)).toMatchObject({
      details: [{ path: ["Basic"] }, { path: ["Observation"] }],
      truncated: { limit: 2 },
    });
  });

  test("has no kind the server does not state", () => {
    for (const path of [["Nope"], [], ["Patient", "p1"]]) {
      expect(() => describeObject(path, description)).toThrow("This server states no kind");
    }
  });

  test("a source is the kind's entry of the description, asked for again", async () => {
    const { send, asked } = scripted(statement(), statement({ kinds: { Basic: {} } }));
    const { parts } = await readSource(send, ["Organization"], description);
    expect(JSON.parse((parts[0] as { text: string }).text)).toMatchObject({ type: "Organization" });
    expect(asked).toEqual([{ route: "description" }]);
    await expect(readSource(send, ["Organization"], description)).rejects.toThrow(
      "states the kind Organization no longer",
    );
  });
});
