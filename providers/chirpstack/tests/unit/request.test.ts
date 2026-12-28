import { describe, expect, test } from "bun:test";
import { ChirpstackFailure } from "../../src/errors";
import { readRequest } from "../../src/request";
import { IDS } from "../helpers/captured";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const { tenant, otherTenant, application, device, gateway } = IDS;
const parse = (request: unknown, connection: { tenant?: string; admin?: boolean } = { tenant }) =>
  readRequest(typeof request === "string" ? request : JSON.stringify(request), {
    admin: false,
    now: NOW,
    ...connection,
  });

function refusal(request: unknown, connection?: { tenant?: string; admin?: boolean }): string {
  try {
    parse(request, connection);
  } catch (error) {
    if (error instanceof ChirpstackFailure && error.kind === "refused-before-send") return error.message;
    throw error;
  }
  throw new Error(`expected a refusal of ${JSON.stringify(request)}`);
}

describe("a list", () => {
  test("takes the connection's tenant, 100 rows and no search when it names none", () => {
    expect(parse({ read: "applications" })).toEqual({ read: "applications", tenant, limit: 100, offset: 0 });
    expect(parse({ read: "gateways", limit: 200 })).toMatchObject({ read: "gateways", tenant, limit: 200 });
    expect(parse({ read: "gateways", tenant: tenant.toUpperCase() })).toMatchObject({ tenant });
    expect(parse({ read: "deviceProfiles", shared: true, search: "abp" })).toMatchObject({
      shared: true,
      search: "abp",
    });
    expect(parse({ read: "devices", application, offset: 1_000, limit: 1_000 })).toEqual({
      read: "devices",
      application,
      limit: 1_000,
      offset: 1_000,
    });
    expect(parse({ read: "multicastGroups", application })).toMatchObject({ application });
  });

  test("needs its container, and only the connection's own tenant", () => {
    expect(refusal({ read: "applications" }, {})).toStartWith('"applications" needs a tenant');
    expect(parse({ read: "applications", tenant: otherTenant }, { admin: true })).toMatchObject({
      tenant: otherTenant,
    });
    expect(refusal({ read: "applications", tenant: otherTenant })).toContain("another tenant than the connection's");
    expect(refusal({ read: "devices" })).toStartWith('"devices" needs an application');
  });

  test("of the tenants is an admin key's", () => {
    expect(parse({ read: "tenants", search: "har" }, { admin: true })).toMatchObject({
      read: "tenants",
      search: "har",
    });
    expect(refusal({ read: "tenants" })).toStartWith("Only an admin key lists tenants");
  });
});

describe("metrics", () => {
  const range = (request: object) => {
    const { from, to, aggregation } = parse(request) as { from: number; to: number; aggregation: string };
    return [new Date(from).toISOString(), new Date(to).toISOString(), aggregation];
  };

  test("cover the last day by hour, the last 31 days by day and the last year by month", () => {
    const read = "deviceMetrics";
    expect(range({ read, device })).toEqual(["2026-12-27T12:00:00.000Z", "2026-12-28T12:00:00.000Z", "HOUR"]);
    expect(range({ read, device, aggregation: "DAY" })[0]).toBe("2026-11-27T12:00:00.000Z");
    expect(range({ read, device, aggregation: "MONTH" })[0]).toBe("2025-12-28T12:00:00.000Z");
    expect(parse({ read: "linkMetrics", device })).toMatchObject({ read: "linkMetrics", id: device });
    expect(parse({ read: "gatewayMetrics", gateway })).toMatchObject({ read: "gatewayMetrics", id: gateway });
  });

  test("take a range with a zone, at most what ChirpStack keeps", () => {
    const read = "gatewayMetrics";
    expect(range({ read, gateway, from: "2026-12-27T02:00:00+02:00", to: "2026-12-28T00:00:00Z" })).toEqual([
      "2026-12-27T00:00:00.000Z",
      "2026-12-28T00:00:00.000Z",
      "HOUR",
    ]);
    const to = "2026-12-28T00:00:00Z";
    expect(range({ read, gateway, from: "2026-12-26T00:00:00Z", to })[0]).toBe("2026-12-26T00:00:00.000Z");
    expect(refusal({ read, gateway, from: "2026-12-25T23:59:59Z", to })).toContain("48 hours");
    expect(refusal({ read, gateway, from: "2026-01-01T00:00:00Z", to, aggregation: "DAY" })).toContain("62 days");
    expect(refusal({ read, gateway, from: "2024-01-01T00:00:00Z", to, aggregation: "MONTH" })).toContain("24 months");
    expect(refusal({ read, gateway, from: to, to })).toContain("before");
    for (const from of ["2026-12-27", "2026-12-27T00:00:00", "yesterday", "2026-02-30T00:00:00Z", 5])
      expect(refusal({ read, gateway, from, to })).toContain('"from"');
    for (const aggregation of ["MINUTE", "hour", 1])
      expect(refusal({ read, gateway, aggregation })).toContain("HOUR, DAY or MONTH");
  });
});

describe("the queue and the streams", () => {
  test("name one device or gateway in either case, and a window of 3 seconds and 50 entries", () => {
    expect(parse({ read: "queue", device: "0A0B0C0D0E0F0A0B" })).toEqual({ read: "queue", id: "0a0b0c0d0e0f0a0b" });
    expect(parse({ read: "deviceEvents", device })).toEqual({
      read: "deviceEvents",
      id: device,
      seconds: 3,
      limit: 50,
    });
    expect(parse({ read: "deviceFrames", device, seconds: 30, limit: 500 })).toMatchObject({ seconds: 30, limit: 500 });
    expect(parse({ read: "gatewayFrames", gateway })).toMatchObject({ read: "gatewayFrames", id: gateway });
  });

  test("a window past its bounds is refused, naming them", () => {
    expect(refusal({ read: "deviceEvents", device, seconds: 31 })).toContain("from 1 to 30");
    expect(refusal({ read: "deviceEvents", device, limit: 501 })).toContain("from 1 to 500");
    expect(refusal({ read: "deviceEvents", device, limit: 0 })).toContain("from 1 to 500");
    expect(refusal({ read: "deviceEvents", device: "01:01:01:01:01:01:01:01" })).toContain("16 hexadecimal digits");
  });
});

describe("what is no read", () => {
  test("is refused with the reads there are", () => {
    for (const text of ["", "  ", "SELECT 1", "[]", "null", '{"read":"queue"}{"read":"queue"}', '"tenants"'])
      expect(refusal(text)).toContain('one JSON object such as {"read": "devices"');
    for (const read of [undefined, "keys", "toString", 4]) expect(refusal({ read })).toContain("gatewayFrames");
  });

  test("an unknown member, a wrong type and null name what the read takes", () => {
    expect(refusal({ read: "devices", application, orderBy: "name" })).toBe(
      '"devices" takes no "orderBy". It takes application, search, limit and offset. Nothing was sent.',
    );
    for (const members of [
      { limit: "5" },
      { limit: 1.5 },
      { limit: 1_001 },
      { limit: null },
      { offset: -1 },
      { offset: 2 ** 32 },
    ])
      expect(refusal({ read: "devices", application, ...members })).toContain("a whole number");
    expect(refusal({ read: "devices", application, search: 1 })).toContain('"search" must be text');
    expect(refusal({ read: "deviceProfiles", shared: "yes" })).toContain("true or false");
    expect(refusal({ read: "devices", application: "cold-store" })).toContain("a UUID");
  });
});
