import { describe, expect, test } from "bun:test";
import { readContainerPath, readObjectPath } from "../../src/paths";

const TENANT = "52f14cd4-c6f1-4fbd-8f87-4025e1d49242";
const APPLICATION = "f3a6e1a0-2b3c-4d5e-8f90-a1b2c3d4e5f6";
const UUID = "0582a734-d6e3-4d90-9947-fbe0aff668ee";
const EUI = "0101010101010101";

describe("tree paths", () => {
  test("a container is a tenant or an application of one", () => {
    expect(readContainerPath([TENANT])).toEqual({ tenant: TENANT });
    expect(readContainerPath([TENANT, APPLICATION])).toEqual({ tenant: TENANT, application: APPLICATION });
    for (const path of [[], ["Harbour"], [EUI], [TENANT, EUI], [TENANT, APPLICATION, UUID]])
      expect(() => readContainerPath(path)).toThrow("no ChirpStack tenant or application");
  });

  test("an object's kind is told by its depth and the form of its last segment", () => {
    expect(readObjectPath([TENANT, EUI])).toEqual({ kind: "gateway", tenant: TENANT, id: EUI });
    expect(readObjectPath([TENANT, UUID])).toEqual({ kind: "device_profile", tenant: TENANT, id: UUID });
    expect(readObjectPath([TENANT, APPLICATION, EUI])).toEqual({
      kind: "device",
      tenant: TENANT,
      application: APPLICATION,
      id: EUI,
    });
    expect(readObjectPath([TENANT, APPLICATION, UUID])).toEqual({
      kind: "multicast_group",
      tenant: TENANT,
      application: APPLICATION,
      id: UUID,
    });
  });

  test("a path of any other form is no object", () => {
    for (const path of [[], [TENANT], [EUI, EUI], [TENANT, "freezer-1"], [TENANT, EUI, EUI], [TENANT, UUID, UUID, EUI]])
      expect(readObjectPath(path)).toBeUndefined();
  });
});
