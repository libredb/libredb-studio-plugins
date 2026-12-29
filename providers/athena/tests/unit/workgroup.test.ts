/** What the open reads of the workgroup, which workgroups it refuses, and what Test Connection says of the rest. */
import { describe, expect, test } from "bun:test";
import { AthenaError } from "../../src/errors";
import { usesTypedLocation, type Workgroup, workgroupCautions, readWorkgroup } from "../../src/workgroup";
import { workgroupWith, WORKGROUP } from "../helpers/fake-athena";
import { refused, scripted } from "../helpers/scripted";

const read = (answer: Parameters<typeof scripted>[0][string], forms: readonly string[] = []) =>
  readWorkgroup(scripted({ GetWorkGroup: answer }).send, "primary", forms);

async function refusal(work: Promise<unknown>): Promise<AthenaError> {
  const error = await work.catch((thrown: unknown) => thrown);
  if (!(error instanceof AthenaError)) throw new Error(`expected a refusal, got ${JSON.stringify(error)}`);
  return error;
}

describe("the read", () => {
  test("asks for the one workgroup, and keeps what a statement depends on", async () => {
    const { send, requests } = scripted({ GetWorkGroup: { WorkGroup: WORKGROUP } });
    expect(await readWorkgroup(send, "primary", [])).toEqual({
      enforced: false,
      outputLocation: "s3://example-results/",
      managed: false,
      scanLimit: 1_000_000_000,
      engine: "Athena engine version 3",
    });
    expect(requests).toEqual([{ operation: "GetWorkGroup", body: { WorkGroup: "primary" } }]);
  });

  test("a workgroup that states nothing is one without settings", async () => {
    expect(await read({ WorkGroup: { Name: "primary" } })).toEqual({
      enforced: false,
      outputLocation: undefined,
      managed: false,
      scanLimit: undefined,
      engine: undefined,
    });
  });

  test("a disabled one, and one on another engine, are refused by name", async () => {
    expect(await refusal(read({ WorkGroup: { ...WORKGROUP, State: "DISABLED" } }))).toMatchObject({
      kind: "config",
      message:
        "The workgroup primary is disabled, so it runs no statement. Enable it in Athena, or enter another workgroup.",
    });
    for (const engine of ["DuckDB engine version 1", "PySpark engine version 3"]) {
      const WorkGroup = workgroupWith({ EngineVersion: { EffectiveEngineVersion: engine } });
      // oxlint-disable-next-line no-await-in-loop -- one engine at a time, so a failure names it.
      expect(await refusal(read({ WorkGroup }))).toMatchObject({
        kind: "config",
        message: `The workgroup primary runs on ${engine}, which this provider does not support. Choose a workgroup on Athena engine version 3.`,
      });
    }
  });

  test("an answer without a workgroup is not Athena's", async () => {
    for (const body of [{}, { WorkGroup: null }, { WorkGroup: [] }]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      expect(await refusal(read(body))).toMatchObject({
        kind: "connection",
        message: "The server's answer is not Athena's. Check Host and Port.",
      });
    }
  });

  test("a key that may not read it opens with nothing known, and an unknown one is refused in the server's words", async () => {
    expect(await read(refused("AccessDeniedException", "GetWorkGroup"))).toBeUndefined();
    expect(
      await refusal(read(refused("InvalidRequestException", "GetWorkGroup", "WorkGroup is not found."))),
    ).toMatchObject({ kind: "config", message: "Athena does not take the workgroup primary: WorkGroup is not found." });
    expect((await refusal(read(refused("ExpiredTokenException", "GetWorkGroup")))).kind).toBe("authentication");
  });

  test("an engine's name that holds the credential is not kept", async () => {
    const WorkGroup = workgroupWith({ EngineVersion: { EffectiveEngineVersion: "Athena engine version a-secret" } });
    expect((await refusal(read({ WorkGroup }, ["a-secret"]))).message).not.toContain("a-secret");
  });
});

describe("Test Connection", () => {
  const settings = { enforced: false, outputLocation: "s3://b/", managed: false, scanLimit: 1, engine: undefined };
  const ids = (changed: Partial<NonNullable<Workgroup["settings"]>>, typed?: string) =>
    workgroupCautions({ name: "wg", settings: { ...settings, ...changed } }, typed).map(({ id }) => id);

  test("has nothing to say of a workgroup with a limit and a location", () => {
    expect(ids({})).toEqual([]);
    expect(ids({}, "s3://typed/")).toEqual([]);
    expect(ids({ outputLocation: undefined }, "s3://typed/")).toEqual([]);
    expect(ids({ outputLocation: undefined, managed: true })).toEqual([]);
  });

  test("names what costs or what fails", () => {
    expect(ids({ scanLimit: undefined })).toEqual(["no-scan-limit"]);
    expect(ids({ outputLocation: undefined })).toEqual(["no-result-location"]);
    expect(ids({ enforced: true }, "s3://typed/")).toEqual(["result-location-unused"]);
    expect(ids({ managed: true }, "s3://typed/")).toEqual(["result-location-unused"]);
  });

  test("a location typed in a connection whose workgroup enforces none of its own does not help", () => {
    const enforced = { ...settings, enforced: true, outputLocation: undefined };
    expect(workgroupCautions({ name: "wg", settings: enforced }, "s3://typed/")).toEqual([
      {
        id: "no-result-location",
        text: "No query result location is set, so every statement will fail. Set it in the workgroup wg, which takes none from a client.",
      },
    ]);
  });

  test("a workgroup the key may not read is said to be unknown", () => {
    expect(workgroupCautions({ name: "wg", settings: undefined }, undefined)).toEqual([
      {
        id: "workgroup-unread",
        text: "This key may not read the workgroup wg, so its limits and its result location are unknown here. Allow athena:GetWorkGroup.",
      },
    ]);
  });

  test("a typed location is sent unless the workgroup is known to set its own", () => {
    expect(usesTypedLocation({ settings: undefined })).toBe(true);
    expect(usesTypedLocation({ settings })).toBe(true);
    expect(usesTypedLocation({ settings: { ...settings, enforced: true } })).toBe(false);
    expect(usesTypedLocation({ settings: { ...settings, managed: true } })).toBe(false);
  });
});
