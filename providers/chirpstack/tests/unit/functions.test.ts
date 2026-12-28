import { describe, expect, test } from "bun:test";
import { type DialectRowActionFunction, dialectRowActionArguments } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { CHIRPSTACK_FUNCTIONS, chirpstackTreeRequest } from "../../src/functions";
import { readRequest } from "../../src/request";
import { IDS } from "../helpers/captured";

const { tenant, application } = IDS;
const parsed = (text: string | null) => readRequest(text ?? "", { tenant, admin: false, now: Date.now() });
const read = (path: readonly string[]) => parsed(chirpstackTreeRequest(path));

describe("the request an object's menu writes", () => {
  test("is one the editor runs, for each kind", () => {
    expect(read([tenant, application, IDS.device])).toMatchObject({ read: "deviceEvents", id: IDS.device });
    expect(read([tenant, IDS.gateway])).toMatchObject({ read: "gatewayFrames", id: IDS.gateway });
    expect(read([tenant, IDS.profile])).toMatchObject({ read: "deviceProfiles", tenant });
    expect(read([tenant, application, IDS.multicastGroup])).toMatchObject({ read: "multicastGroups", application });
  });

  test("is refused for a path of no object", () => {
    expect(() => chirpstackTreeRequest([tenant])).toThrow("names no ChirpStack object");
  });
});

describe("the request a row action runs", () => {
  const [engine] = manifest.engines;
  const { rowAction } = engine?.editor.dialect.requestFunctions ?? {};
  const written = (path: readonly string[], action: string, kind: string) => {
    const functions: Readonly<Record<string, unknown>> = CHIRPSTACK_FUNCTIONS.chirpstack;
    const write = functions[rowAction ?? ""] as DialectRowActionFunction;
    return write(...dialectRowActionArguments(path, action, { kind, readOnly: false }));
  };
  const device = [tenant, application, IDS.device];
  const gateway = [tenant, IDS.gateway];

  test("is declared for a device's events and a device's and a gateway's frames, and a click still opens the source", () => {
    expect(engine?.objects.rowActions).toEqual([
      { id: "events", label: "Read events", kinds: ["device"] },
      { id: "frames", label: "Read frames", kinds: ["device", "gateway"] },
    ]);
  });

  test("is one the editor runs, for each action and kind", () => {
    expect(parsed(written(device, "events", "device"))).toMatchObject({ read: "deviceEvents", id: IDS.device });
    expect(parsed(written(device, "frames", "device"))).toMatchObject({ read: "deviceFrames", id: IDS.device });
    expect(parsed(written(gateway, "frames", "gateway"))).toMatchObject({ read: "gatewayFrames", id: IDS.gateway });
  });

  test("is refused for an unknown action, a kind without it and a path of no object", () => {
    expect(() => written(device, "queue", "device")).toThrow('declares no row action "queue" for a device');
    expect(() => written(device, "constructor", "device")).toThrow('no row action "constructor"');
    expect(() => written(gateway, "events", "gateway")).toThrow('declares no row action "events" for a gateway');
    expect(() => written([tenant, IDS.profile], "frames", "device_profile")).toThrow("for a device_profile");
    expect(() => written([tenant], "events", "device")).toThrow("names no ChirpStack object");
  });
});
