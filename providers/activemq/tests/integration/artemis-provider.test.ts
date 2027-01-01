/**
 * The served record against a bridge that answers what Artemis 2.44.0 and 2.58.0 were captured to answer: each call
 * Studio makes, and what may never leave the package.
 */
import { describe, expect, test } from "bun:test";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { throwingEgress } from "../helpers/egress";
import { html, list, type Page } from "../helpers/fake-bridge";
import { capturedReplies, VERSIONS } from "../helpers/fixtures";
import { callContext, type Opening, openContext, refusalOf, served } from "../helpers/served";
import { bridge, session } from "../helpers/session";

describe.each([...VERSIONS.artemis])("Artemis %s", (version) => {
  const captured = capturedReplies({ engine: "artemis", version });
  const replaying = async () => {
    const server = await bridge({ captured, signIn: true });
    const record = served();
    const { handle, serverVersion } = await record.open(openContext(server.port));
    await record.close(handle, callContext());
    return { server, serverVersion };
  };
  const opened = () => session("artemis", { captured, replies: { open: captured.get(OPEN) as never } });
  const OPEN = JSON.stringify({
    type: "read",
    mbean: "org.apache.activemq.artemis:broker=*",
    attribute: ["Name", "Version", "Active"],
  });

  test("is opened with one request", async () => {
    const { server, serverVersion } = await replaying();
    expect(serverVersion).toBe(version);
    expect(server.asked()).toEqual(["open"]);
  });

  test("shows each kind of message", async () => {
    const { run } = await opened();
    const { rows, warnings } = await run("browse kinds");
    const held = "bytes, as the broker holds them";
    expect(rows.map(({ type, body_form: form }) => [type, form])).toEqual([
      ["text", "text"],
      ["bytes", "bytes"],
      ["bytes", "bytes as text"],
      ["bytes", "bytes"],
      ["map", held],
      ["stream", held],
      ["object", held],
      ["message", undefined],
      ["text", "text"],
      ["text", "text"],
      ["text", "text"],
    ]);
    expect(rows[0]).toMatchObject({
      body: '{"order":9007199254740993,"city":"\u0130zmir","note":"line\\nbreak"}',
      priority: 9,
      persistent: true,
      redelivered: false,
      correlation_id: "corr-1",
      reply_to: "queue://answers",
      jms_type: "order.created",
      group_id: "g1",
      protocol: "CORE",
    });
    for (const member of ['"big":"9007199254740993"', '"most":"9223372036854775807"', '"price":0.1', '"__proto__":']) {
      expect(rows[0]?.properties).toContain(member);
    }
    expect(Date.parse(String(rows[0]?.expires)) - Date.parse(String(rows[0]?.time))).toBe(86_400_000);
    expect(warnings).toEqual([]);
  });

  test("tells what it does not show", async () => {
    const { run } = await opened();
    expect((await run("browse held")).warnings).toEqual([
      "3 messages are out for delivery; Artemis does not show them.",
    ]);
    expect((await run("browse later")).warnings).toEqual([
      "1 message is scheduled for later; Artemis does not show it.",
    ]);
    expect((await run("browse large")).warnings).toEqual([
      "2 messages are large, and Artemis does not show their body.",
    ]);
    expect((await run("browse texts")).warnings[0]).toContain("3 texts here end");
    expect((await run("browse numbered limit 3")).warnings[0]).toStartWith("The first 3 of 1,000 messages are shown.");
    expect((await refusalOf(run("browse numbered where n =") as Promise<unknown>)).kind).toBe("query");
  });

  test("has its lists, its tree and its overview", async () => {
    const { run, source, tree, overview } = await opened();
    const { rows } = await run("queues");
    expect(rows.find(({ name }) => name === "numbered")).toMatchObject({
      address: "numbered",
      messages: 1_000,
      durable: true,
    });
    expect((await run("consumers held")).rows).toMatchObject([
      { queue: "held", client_id: expect.any(String), in_transit: 3 },
    ]);
    expect((await run("connections")).rows.length).toBeGreaterThan(0);
    expect((await run("addresses")).rows.length).toBeGreaterThan(20);
    const { counts } = (await tree({ action: "count" })) as { counts: Record<string, { count: number }> };
    expect(counts.queue?.count).toBeLessThanOrEqual(rows.length);
    const document = (await source("address", "twin")) as { queues: unknown[]; settings: object };
    expect(document.queues).toMatchObject([{ name: "twin", routing_type: "ANYCAST", durable: true }]);
    expect(Object.keys(document.settings).length).toBeGreaterThan(5);
    const { metrics = [] } = await overview();
    expect(metrics).toHaveLength(10);
  });
});

describe("open", () => {
  test("with a wrong password leaves no socket", async () => {
    const server = await bridge({ signIn: true, page: { status: 403, headers: {} } });
    const wrong = served().open(openContext(server.port, { connection: { password: "other" } }));
    expect((await refusalOf(wrong)).kind).toBe("authentication");
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(server.sockets.open).toBe(0);
  });

  test("of a connection that is refused sends nothing", async () => {
    const server = await bridge();
    const openings: Opening[] = [
      { connection: { password: "" } },
      { connection: { user: "a:b" } },
      { connection: { host: "mq.example" } },
      { connection: { origin: "localhost" } },
      { egress: null },
    ];
    for (const opening of openings) {
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.sockets.dialled).toBe(0);
  });

  test("passes on a refusal of Studio's egress service as it is", async () => {
    const server = await bridge();
    const refusal = new Error("Studio refuses this address");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opened)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });
});

test("a command that is refused is not sent, and the host is told so", async () => {
  const { server, execute } = await session("artemis");
  expect(await refusalOf(execute("purge orders"))).toEqual({
    kind: "refused-before-send",
    outcome: "not-sent",
    message: "This connection only looks: purge is not offered. Nothing was sent.",
  });
  expect(server.requests).toEqual([]);
});

describe("a run that ends early", () => {
  test("by a cancel of its name, and the next one is answered", async () => {
    const { server, record, handle, execute, run } = await session("artemis", { replies: { queues: list([]) } });
    const reached = Promise.withResolvers<void>();
    server.page = () => {
      reached.resolve();
      return undefined;
    };
    const waiting = refusalOf(execute("queues", { runId: "a" }));
    await reached.promise;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("b")).toEqual({ cancelled: false });
    expect(await cancel("a")).toEqual({ cancelled: true });
    expect(await waiting).toEqual({ kind: "cancelled", message: "The request was cancelled." });
    expect(await cancel("a")).toEqual({ cancelled: false });
    server.page = undefined;
    expect((await run("queues")).rows).toEqual([]);
  });

  test("by the close of its session", async () => {
    const { server, execute, close } = await session("artemis");
    const reached = Promise.withResolvers<void>();
    server.page = () => {
      reached.resolve();
      return undefined;
    };
    const waiting = refusalOf(execute("queues"));
    await reached.promise;
    await close();
    expect(["connection", "cancelled"]).toContain(String((await waiting).kind));
  });

  test("by the statement timeout of the connection, or by what the call has left", async () => {
    const stall = () => undefined;
    const slow = await session("artemis", {}, { statementTimeoutMs: 1_000 });
    slow.server.page = stall;
    expect((await refusalOf(slow.execute("queues"))).message).toBe("The broker did not answer within 1 second.");
    const short = await session("artemis");
    short.server.page = stall;
    expect((await refusalOf(short.execute("queues", {}, { deadlineMs: 200 }))).kind).toBe("timeout");
  });
});

test("no password is in a sentence, in whatever place the broker repeats it", async () => {
  const { server, execute, tree, overview, check, source } = await session("artemis");
  const calls = [
    () => execute("queues"),
    () => execute("browse orders"),
    () => execute("browse orders where n = 1"),
    () => tree({ action: "count" }),
    () => tree({ action: "list", kind: "queue" }),
    () => source("address", "a"),
    () => overview(),
    () => check(),
  ];
  const secrets = [PASSWORD, BASIC, encodeURIComponent(PASSWORD)];
  const pages = secrets.flatMap((secret): Page[] => [
    { ...html(500), body: secret },
    { body: secret },
    { body: JSON.stringify({ status: 500, error: secret, error_type: secret }) },
    { body: JSON.stringify([1, 2, 3].map(() => ({ status: 403, error: `no: ${secret}` }))) },
    { body: JSON.stringify({ status: 200, value: secret }) },
    { body: JSON.stringify({ status: 200, value: JSON.stringify({ data: [{ name: secret }] }) }) },
  ]);
  for (const page of pages) {
    server.page = page;
    for (const call of calls) {
      const { message } = await refusalOf(call() as Promise<unknown>).catch((error: Error) => error);
      // An answer that is none of a refusal is told by refusalOf as one that was expected to be.
      for (const secret of secrets.slice(0, 2)) expect(message).not.toContain(secret);
    }
  }
});
