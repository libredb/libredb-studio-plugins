/** The source document: what each part holds, and that a part one server refuses leaves the others readable. */
import { afterEach, describe, expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { capturedBody, type KeyOwner } from "../helpers/captures";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import { asked, surfaceFor, type TestSurface } from "../helpers/surface";

const opened: TestSurface[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

async function source(owner: KeyOwner, path: string[], changed: Record<string, Handler> = {}) {
  const under = await surfaceFor(owner, changed);
  opened.push(under);
  const document = await readSource(under.surface, path);
  const text = (id: string) => {
    const part = document.parts.find((each) => each.id === id);
    if (part === undefined) throw new Error(`no part ${id}`);
    return "unavailable" in part ? part.unavailable : part.text;
  };
  return { document, text, server: under.server };
}

const DEVICE = "/applications/app1/devices/otaa-1";
const FORBIDDEN = errorAnswer(403, "pkg/auth/rights:insufficient_gateway_rights", {
  missing: ["RIGHT_GATEWAY_STATUS_READ"],
});

describe("a device", () => {
  test("is its registry entry, its network state without the uplinks and its formatter", async () => {
    const { document, text, server } = await source("application", ["app1", "otaa-1"]);
    expect(document.path).toEqual(["app1", "otaa-1"]);
    expect(document.kind).toBe("device");
    expect(document.parts.map(({ id, label }) => [id, label])).toEqual([
      ["registry", "Registry entry"],
      ["network", "Network state"],
      ["formatter", "Uplink formatter"],
    ]);
    expect(text("registry")).toBe(JSON.stringify(capturedBody(DEVICE), null, 2));
    const network = JSON.parse(text("network"));
    expect(network.session.dev_addr).toBe((capturedBody(`/ns${DEVICE}`).session as { dev_addr: string }).dev_addr);
    expect(network.mac_state.current_parameters.rx2_frequency).toBe("869525000");
    expect(network.mac_state.recent_uplinks).toBeUndefined();
    expect(text("formatter")).toStartWith("function decodeUplink(input) {\n");
    expect(document.parts.map((part) => ("language" in part ? [part.language, part.origin, part.form] : []))).toEqual([
      ["json", "rendered", "partial"],
      ["json", "rendered", "partial"],
      ["javascript", "stored", "complete"],
    ]);
    expect(asked(server).sort()).toEqual([`/applications/app1/devices/otaa-1`, `/as${DEVICE}`, `/ns${DEVICE}`]);
  });

  test("a part is shown without indentation where indenting it would take more than 1,000,000 characters, and cut at as many", async () => {
    const deep = JSON.parse(`${"[".repeat(30)}${Array.from({ length: 20_000 }, () => "0").join()}${"]".repeat(30)}`);
    const long = { a: "x".repeat(1_000_000) };
    const { document } = await source("application", ["app1", "otaa-1"], {
      [DEVICE]: { body: { deep } },
      [`/ns${DEVICE}`]: { body: long },
    });
    expect(document.parts[0]).toMatchObject({ id: "registry", text: JSON.stringify({ deep }) });
    expect(document.parts[0]).not.toHaveProperty("truncated");
    expect(document.parts[1]).toMatchObject({
      id: "network",
      text: JSON.stringify(long).slice(0, 1_000_000),
      truncated: { limit: 1_000_000, reason: "the source read was bounded at 1,000,000 characters by its caller" },
    });
  });

  test("that only the Identity Server knows says so in the other parts", async () => {
    const { text } = await source("application", ["app1", "is-only"]);
    expect(text("network")).toBe("The device is not registered in the Network Server.");
    expect(text("formatter")).toBe("The device is not registered in the Application Server.");
  });

  test("is text: markup and control characters stay data, and a formatter is shown and never run", async () => {
    const script = "globalThis.formatterRan = true; // <script>alert(1)</script> \u001b[31m";
    const description = "<img src=x onerror=alert(1)> \u001b]0;title\u0007";
    const { text } = await source("application", ["app1", "otaa-1"], {
      [DEVICE]: { body: { ...capturedBody(DEVICE), description } },
      [`/as${DEVICE}`]: {
        body: { ids: {}, formatters: { up_formatter: "FORMATTER_JAVASCRIPT", up_formatter_parameter: script } },
      },
    });
    expect(text("formatter")).toBe(script);
    expect(Object.hasOwn(globalThis, "formatterRan")).toBe(false);
    expect(text("registry")).not.toContain("\u001b");
    expect(JSON.parse(text("registry")).description).toBe(description);
  });

  test("without a script of its own names what decodes it", async () => {
    const as = (formatters?: object) => ({
      [`/as${DEVICE}`]: { body: { ids: {}, ...(formatters && { formatters }) } },
    });
    expect((await source("application", ["app1", "otaa-1"], as())).text("formatter")).toBe(
      "This device has no uplink formatter of its own.",
    );
    const none = as({ up_formatter: "FORMATTER_NONE" });
    expect((await source("application", ["app1", "otaa-1"], none)).text("formatter")).toBe(
      "This device has no uplink formatter of its own.",
    );
    const repository = as({ up_formatter: "FORMATTER_REPOSITORY", up_formatter_parameter: "" });
    expect((await source("application", ["app1", "otaa-1"], repository)).text("formatter")).toBe(
      "This device's formatter is of type FORMATTER_REPOSITORY, which holds no script here.",
    );
    const odd = as({ up_formatter: "<b>odd</b>" });
    expect((await source("application", ["app1", "otaa-1"], odd)).text("formatter")).not.toContain("<b>");
  });
});

describe("a gateway", () => {
  test("is its registry entry and its connection", async () => {
    const { document, text } = await source("gateway", ["Gateways", "gw1"]);
    expect(document.kind).toBe("gateway");
    expect(JSON.parse(text("registry"))).toEqual(capturedBody("/gateways/gw1"));
    expect(JSON.parse(text("connection")).uplink_count).toBe(
      capturedBody("/gs/gateways/gw1/connection/stats").uplink_count,
    );
  });

  test("that is gone has its last connection, named as that", async () => {
    const { document, text } = await source("organization", ["Gateways", "gw-gone"]);
    expect(document.parts.map(({ id, label }) => [id, label])).toEqual([
      ["registry", "Registry entry"],
      ["connection", "Last connection, now ended"],
    ]);
    expect(JSON.parse(text("connection")).disconnected_at).toBe(
      capturedBody("/gs/gateways/gw-gone/connection/stats").disconnected_at,
    );
  });

  test("without a connection says so", async () => {
    const { text } = await source("organization", ["Gateways", "gw-never"]);
    expect(text("connection")).toBe("The gateway is not connected to this Gateway Server.");
  });

  test("keeps its registry entry when the key may not read its connection", async () => {
    const { text } = await source("gateway", ["Gateways", "gw1"], { "/gs/gateways/gw1/connection/stats": FORBIDDEN });
    expect(JSON.parse(text("registry")).name).toBe("Roof");
    expect(text("connection")).toContain("It lacks RIGHT_GATEWAY_STATUS_READ.");
  });
});

test("a refused registry entry fails the document", async () => {
  await expect(source("gateway", ["Gateways", "gw1"], { "/gateways/gw1": FORBIDDEN })).rejects.toThrow("may not read");
});

test("a failure that is no answer of the server fails the document, whichever part it meets", async () => {
  await expect(
    source("gateway", ["Gateways", "gw1"], { "/gs/gateways/gw1/connection/stats": { status: 200, body: "<html>" } }),
  ).rejects.toThrow("not as The Things Stack");
});
