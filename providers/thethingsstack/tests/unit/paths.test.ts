/** The tree's paths: which containers and objects a path names, and that nothing else is read as one. */
import { describe, expect, test } from "bun:test";
import { GATEWAYS_CONTAINER, readContainerPath, readObjectPath } from "../../src/paths";

describe("container paths", () => {
  test("a path names an application or the Gateways container", () => {
    expect(readContainerPath(["app1"])).toEqual({ kind: "device", application: "app1" });
    expect(readContainerPath([GATEWAYS_CONTAINER])).toEqual({ kind: "gateway" });
  });

  test("the Gateways container can never be an application, since an id is lower case", () => {
    expect(GATEWAYS_CONTAINER).not.toBe(GATEWAYS_CONTAINER.toLowerCase());
    expect(readContainerPath(["gateways"])).toEqual({ kind: "device", application: "gateways" });
  });

  test.each([[[]], [["app1", "x"]], [["../x"]], [["App1"]], [[""]]])("refuses %j", (path) => {
    expect(() => readContainerPath(path)).toThrow("This path names no application and not the Gateways container.");
  });
});

describe("object paths", () => {
  test("a path names a device of an application or a gateway", () => {
    expect(readObjectPath(["app1", "otaa-1"])).toEqual({ kind: "device", application: "app1", device: "otaa-1" });
    expect(readObjectPath(["Gateways", "gw1"])).toEqual({ kind: "gateway", gateway: "gw1" });
  });

  test.each([[["app1"]], [["app1", "otaa-1", "x"]], [["app1", "a/b"]], [["Gateways", "GW1"]]])("refuses %j", (path) => {
    expect(() => readObjectPath(path)).toThrow("This path names no end device and no gateway.");
  });
});
