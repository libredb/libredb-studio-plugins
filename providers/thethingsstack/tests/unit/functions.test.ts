/** The requests Studio writes for an object of the tree: each parses, and names the object. */
import { describe, expect, test } from "bun:test";
import { type DialectRowActionFunction, dialectRowActionArguments } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import {
  THETHINGSSTACK_FUNCTIONS,
  thethingsstackRowActionRequest,
  thethingsstackSelectRequest,
  thethingsstackTableRequest,
} from "../../src/functions";
import { readRequest } from "../../src/request";

/** What Studio hands the function for one action of a row. */
function action(path: string[], id: string, kind: string): string | null {
  const write: DialectRowActionFunction = thethingsstackRowActionRequest;
  return write(...dialectRowActionArguments(path, id, { kind, readOnly: true }));
}

describe("a row's actions", () => {
  const [engine] = manifest.engines;

  test("are a device's uplinks alone, which no source shows, and none runs on a click", () => {
    expect(engine?.objects.rowActions).toEqual([{ id: "uplinks", label: "Read uplinks", kinds: ["device"] }]);
    const name = engine?.editor.dialect.requestFunctions.rowAction;
    expect(name).toBe("thethingsstackRowActionRequest");
    expect(THETHINGSSTACK_FUNCTIONS.thethingsstack.thethingsstackRowActionRequest).toBe(thethingsstackRowActionRequest);
  });

  test("write a request the package takes", () => {
    const text = action(["app1", "otaa-1"], "uplinks", "device");
    expect(readRequest(String(text))).toEqual({ read: "uplinks", application: "app1", device: "otaa-1" });
  });

  test("are refused where the manifest states none", () => {
    expect(() => action(["app1", "otaa-1"], "delete", "device")).toThrow("no such action");
    expect(() => action(["Gateways", "gw1"], "uplinks", "gateway")).toThrow("no such action");
    expect(() => action(["app1"], "uplinks", "device")).toThrow("names no end device");
  });
});

describe("the written requests", () => {
  test("of a device read the device or its uplinks", () => {
    expect(readRequest(thethingsstackTableRequest(["app1", "otaa-1"]))).toEqual({
      read: "device",
      application: "app1",
      device: "otaa-1",
    });
    expect(readRequest(thethingsstackSelectRequest(["app1", "otaa-1"])).read).toBe("uplinks");
  });

  test("of a gateway read the gateway", () => {
    for (const write of [thethingsstackTableRequest, thethingsstackSelectRequest]) {
      expect(readRequest(write(["Gateways", "gw1"]))).toEqual({ read: "gateway", gateway: "gw1" });
    }
  });

  test("the text is as a person would write it", () => {
    expect(thethingsstackTableRequest(["Gateways", "gw1"])).toBe('{"read": "gateway", "gateway": "gw1"}');
  });

  test("a path outside the tree writes nothing", () => {
    expect(() => thethingsstackTableRequest(["app1"])).toThrow("names no end device");
  });
});
