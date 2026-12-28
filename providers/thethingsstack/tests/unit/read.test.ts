/** One request text to one answer: which routes it reads, how a page is cut, and what each kind of key is told. */
import { afterEach, describe, expect, test } from "bun:test";
import { type ReadAnswer, runRead, UNLIMITED_ROWS } from "../../src/read";
import { capturedBody, type KeyOwner, pagedList } from "../helpers/captures";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import { asked, surfaceFor, type TestSurface } from "../helpers/surface";

const opened: TestSurface[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

const ALL = { unlimited: true } as const;

async function run(
  owner: KeyOwner,
  request: object,
  page: Parameters<typeof runRead>[2] = ALL,
  changed: Record<string, Handler> = {},
) {
  const under = await surfaceFor(owner, changed);
  opened.push(under);
  const answer = await runRead(under.surface, JSON.stringify(request), page);
  return { answer, asked: asked(under.server) };
}

const column = ({ columns, rows }: ReadAnswer, name: string) => rows.map((row) => row[columns.indexOf(name)]);

describe("lists", () => {
  test("devices page by page, in the order asked for", async () => {
    const request = { read: "devices", application: "app1" };
    const { answer, asked: pages } = await run("application", request, { limit: 2, offset: 2 });
    expect(column(answer, "device_id")).toEqual(["abp-4", "abp-5"]);
    expect(answer).toMatchObject({ warnings: [], bounded: false });
    expect(pages).toEqual(["/applications/app1/devices?2@2"]);
  });

  test("a read without a limit stops at the bound and says of how many", async () => {
    const many = Array.from({ length: UNLIMITED_ROWS + 5 }, (_value, at) => ({ ids: { gateway_id: `gw-${at}` } }));
    const { answer } = await run("user", { read: "gateways" }, ALL, { "/gateways": pagedList("gateways", many) });
    expect(answer.rows).toHaveLength(UNLIMITED_ROWS);
    expect(answer.bounded).toBe(true);
    expect(answer.warnings).toEqual(["10,000 of 10,005 rows are shown, the most one read answers."]);
    const limited = { limit: UNLIMITED_ROWS + 1, offset: 0 };
    const cut = await run("user", { read: "gateways" }, limited, { "/gateways": pagedList("gateways", many) });
    expect(cut.answer.bounded).toBe(true);
    const under = await run("user", { read: "gateways" });
    expect(under.answer).toMatchObject({ bounded: false, warnings: [] });
  });

  test("a list that changed while it was read says so", async () => {
    let removed = 0;
    const { answer } = await run(
      "organization",
      { read: "gateways" },
      { unlimited: true },
      {
        "/gateways": (request, response) => {
          const rest = Array.from({ length: 2500 - removed }, (_value, at) => ({ ids: { gateway_id: `gw-${at}` } }));
          removed = 10;
          const list = pagedList("gateways", rest);
          return typeof list === "function" ? list(request, response) : list;
        },
      },
    );
    expect(answer.warnings).toEqual([
      "The list changed while it was read, so a row may be missing or shown twice. Read it again.",
    ]);
  });

  test("an application's key reads its application and a gateway's key its gateway, by id", async () => {
    const application = await run("application", { read: "applications" });
    expect(column(application.answer, "application_id")).toEqual(["app1"]);
    expect(application.asked).toEqual(["/applications/app1"]);
    const gateway = await run("gateway", { read: "gateways" }, { limit: 10, offset: 0 });
    expect(column(gateway.answer, "gateway_id")).toEqual(["gw1"]);
    expect(gateway.asked).toEqual(["/gateways/gw1"]);
    expect((await run("gateway", { read: "gateways" }, { limit: 10, offset: 10 })).answer.rows).toEqual([]);
  });

  test("a list the key has nothing in is refused before a request, rather than answered empty", async () => {
    await expect(run("gateway", { read: "applications" })).rejects.toThrow(
      "This is the API key of a gateway, which lists no applications.",
    );
    await expect(run("application", { read: "gateways" })).rejects.toThrow(
      "This is the API key of an application, which lists no gateways.",
    );
    expect(asked((opened.at(-1) as TestSurface).server)).toEqual([]);
  });
});

describe("one record", () => {
  test("a device is read from its three servers", async () => {
    const { answer, asked: routes } = await run("application", {
      read: "device",
      application: "app1",
      device: "otaa-1",
    });
    expect(column(answer, "dev_addr")).toEqual([
      (capturedBody("/ns/applications/app1/devices/otaa-1").session as { dev_addr: string }).dev_addr,
    ]);
    expect(column(answer, "formatter")).toEqual(["FORMATTER_JAVASCRIPT"]);
    expect(routes).toHaveLength(3);
  });

  test("a device only the Identity Server knows is a row with a state", async () => {
    const { answer } = await run("application", { read: "device", application: "app1", device: "is-only" });
    expect(column(answer, "network_state")).toEqual(["not registered"]);
  });

  test("a gateway that is not connected is a row with a state", async () => {
    const { answer } = await run("organization", { read: "gateway", gateway: "gw-never" });
    expect(column(answer, "connection_state")).toEqual(["not connected"]);
  });

  test("a right the key lacks fails the read, so no state is guessed", async () => {
    const forbidden = errorAnswer(403, "pkg/auth/rights:insufficient_gateway_rights", {
      missing: ["RIGHT_GATEWAY_STATUS_READ"],
    });
    await expect(
      run("gateway", { read: "gateway", gateway: "gw1" }, ALL, { "/gs/gateways/gw1/connection/stats": forbidden }),
    ).rejects.toThrow("It lacks RIGHT_GATEWAY_STATUS_READ.");
  });

  test("a page past the one row is empty", async () => {
    const request = { read: "gateway", gateway: "gw1" };
    expect((await run("gateway", request, { limit: 5, offset: 1 })).answer.rows).toEqual([]);
  });
});

describe("uplinks", () => {
  test("say what the server keeps, and are cut to the page", async () => {
    const request = { read: "uplinks", application: "app1", device: "otaa-1" };
    const { answer, asked: routes } = await run("application", request, { limit: 1, offset: 1 });
    expect(answer.rows).toHaveLength(1);
    expect(answer.warnings).toEqual([
      "The Network Server keeps the last 20 uplinks of a device. Their payload is encrypted and is not shown.",
    ]);
    expect(routes).toEqual(["/ns/applications/app1/devices/otaa-1"]);
  });

  test("of a device the Network Server does not know are none, with the reason", async () => {
    const { answer } = await run("application", { read: "uplinks", application: "app1", device: "is-only" });
    expect(answer.rows).toEqual([]);
    expect(answer.warnings).toEqual(["The device is not registered in the Network Server."]);
  });
});

test("a text that is no request is refused before a request", async () => {
  await expect(run("application", { read: "everything" })).rejects.toThrow("Nothing was sent.");
  expect(asked((opened.at(-1) as TestSurface).server)).toEqual([]);
});
