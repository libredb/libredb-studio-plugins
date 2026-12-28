/**
 * The read request: one JSON object with a `read` member. Every text that is none is refused before anything is sent,
 * and no refusal repeats what was typed, since a key may have been pasted there.
 */
import { describe, expect, test } from "bun:test";
import { ThethingsstackError } from "../../src/errors";
import { readRequest } from "../../src/request";

const refusal = (text: string): string => {
  try {
    readRequest(text);
  } catch (error) {
    expect(error).toBeInstanceOf(ThethingsstackError);
    expect((error as ThethingsstackError).kind).toBe("refused-before-send");
    expect((error as Error).message).toEndWith("Nothing was sent.");
    return (error as Error).message;
  }
  throw new Error("nothing was refused");
};
const write = (request: object) => JSON.stringify(request);

describe("the forms", () => {
  test("a list takes an order of its own, and the id without one", () => {
    expect(readRequest('{"read": "applications"}')).toEqual({ read: "applications", order: "application_id" });
    expect(readRequest('{"read": "gateways", "order": "-name"}')).toEqual({ read: "gateways", order: "-name" });
    expect(readRequest(write({ read: "devices", application: "App1", order: "-last_seen_at" }))).toEqual({
      read: "devices",
      application: "app1",
      order: "-last_seen_at",
    });
  });

  test("a single read takes its ids, in either case", () => {
    const ids = { application: "APP1", device: "Otaa-1" };
    expect(readRequest(write({ read: "device", ...ids }))).toEqual({
      read: "device",
      application: "app1",
      device: "otaa-1",
    });
    expect(readRequest(write({ read: "uplinks", ...ids })).read).toBe("uplinks");
    expect(readRequest(' \n{"read": "gateway", "gateway": "GW1"}\n')).toEqual({ read: "gateway", gateway: "gw1" });
  });
});

describe("the refusals", () => {
  test.each(["", "gateways", "[]", "null", '"read"', "{", "SELECT 1"])("%j is no JSON object", (text) => {
    expect(refusal(text)).toContain("one JSON object");
  });

  test("a member written twice is refused, since JSON would keep the last without a word", () => {
    expect(refusal('{"read": "gateways", "read": "applications"}')).toContain("written twice");
  });

  test.each([{}, { read: "users" }, { read: 1 }, { read: "constructor" }, { read: null }])(
    "%j names no read, and the reads are listed",
    (request) => {
      expect(refusal(write(request))).toContain("applications, devices, device, uplinks, gateways, gateway");
    },
  );

  test("a member the read does not take is refused with those it takes", () => {
    const message = refusal(write({ read: "gateways", limit: 5 }));
    expect(message).toContain('"gateways" takes read and order only');
    expect(refusal(write({ read: "device", application: "app1", device: "abc", order: "name" }))).toContain(
      '"device" takes read, application and device only',
    );
  });

  test("a missing id, an id of another type and an id outside the form are refused", () => {
    expect(refusal(write({ read: "devices" }))).toContain('"application" must be an id');
    expect(refusal(write({ read: "gateway", gateway: 7 }))).toContain('"gateway" must be an id');
    expect(refusal(write({ read: "gateway", gateway: "../applications" }))).toContain('"gateway" must be an id');
    expect(refusal(write({ read: "uplinks", application: "app1" }))).toContain('"device" must be an id');
  });

  test("an order of another list, or of another type, is refused with the read's own", () => {
    expect(refusal(write({ read: "gateways", order: "last_seen_at" }))).toContain("gateway_id, name, created_at");
    expect(refusal(write({ read: "applications", order: "--name" }))).toContain('"order" must be one of');
    expect(refusal(write({ read: "applications", order: 1 }))).toContain('"order" must be one of');
  });

  test("an order the server takes and does not follow is refused, rather than answered in another", () => {
    expect(refusal(write({ read: "gateways", order: "gateway_eui" }))).toContain('"order" must be one of');
    for (const order of ["dev_eui", "join_eui", "description"]) {
      expect(refusal(write({ read: "devices", application: "app1", order }))).toContain('"order" must be one of');
    }
  });

  test("no refusal repeats the text", () => {
    for (const text of [
      "NNSXS.SECRET",
      '{"NNSXS.SECRET": 1}',
      '{"read": "NNSXS.SECRET"}',
      '{"read": "gateway", "gateway": "NNSXS.SECRET"}',
      '{"read": "gateways", "order": "NNSXS.SECRET"}',
      '{"read": "gateways", "NNSXS.SECRET": 1}',
    ]) {
      expect(refusal(text)).not.toContain("NNSXS");
    }
  });
});
