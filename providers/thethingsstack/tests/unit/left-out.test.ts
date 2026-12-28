/** What a user is told of the members an answer lost to the drop of keys: their names, cut, counted and never the API key. */
import { afterEach, expect, test } from "bun:test";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { leftOutSentence } from "../../src/left-out";
import { runRead } from "../../src/read";
import { readSource } from "../../src/source";
import { capturedBody, pagedList } from "../helpers/captures";
import { passThroughEgress } from "../helpers/egress";
import type { Handler } from "../helpers/fake-server";
import { surfaceFor, type TestSurface } from "../helpers/surface";

const opened: TestSurface[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

async function under(changed: Record<string, Handler>) {
  const each = await surfaceFor("organization", changed);
  opened.push(each);
  return each.surface;
}

const DEVICE = "/applications/app1/devices/otaa-1";
const ALL = { unlimited: true } as const;
const TOLD = "Left out, because members with these names can hold keys: Key, token.";
const named = { body: { ...capturedBody(DEVICE), attributes: { site: "north", token: "A7", Key: "B9" } } };

test("a read warns of the attributes it left out, over every page and server it read", async () => {
  const surface = await under({ [DEVICE]: named });
  const one = await runRead(surface, '{"read": "device", "application": "app1", "device": "otaa-1"}', ALL);
  expect(one.warnings).toEqual([TOLD]);
  const list = await under({
    "/gateways": pagedList(
      "gateways",
      Array.from({ length: 1500 }, (_value, at) => ({
        attributes: at === 0 ? { token: "A7" } : at === 1200 ? { Key: "B9" } : {},
      })),
    ),
  });
  expect((await runRead(list, '{"read": "gateways"}', ALL)).warnings).toEqual([TOLD]);
});

test("a source has a part that says so, and none where nothing was left out", async () => {
  const { parts } = await readSource(await under({ [DEVICE]: named }), ["app1", "otaa-1"]);
  expect(parts.map(({ id }) => id)).toEqual(["registry", "network", "formatter", "left-out"]);
  expect(parts[3]).toEqual({ id: "left-out", label: "Left out", unavailable: TOLD, statement: true });
  expect(JSON.stringify(parts)).not.toMatch(/A7|B9/);
  const whole = await readSource(await under({}), ["app1", "otaa-1"]);
  expect(whole.parts.map(({ id }) => id)).toEqual(["registry", "network", "formatter"]);
});

test("the token every gateway sends with an uplink is no news", async () => {
  const surface = await under({});
  const request = '{"read": "uplinks", "application": "app1", "device": "otaa-1"}';
  expect(JSON.stringify(capturedBody(`/ns${DEVICE}`))).toContain("uplink_token");
  expect((await runRead(surface, request, ALL)).warnings.join()).not.toContain("Left out");
});

test("twenty names are written, each cut, and the rest is counted", () => {
  const names = Array.from({ length: 23 }, (_value, at) => `${"_".repeat(at)}key`);
  const sentence = String(leftOutSentence(names));
  expect(sentence).toEndWith(" and 3 more.");
  expect(sentence.split(", ").length - 1).toBe(20);
  expect(leftOutSentence([`${"_".repeat(500)}key`])).toBe(
    `Left out, because members with these names can hold keys: ${"_".repeat(40)}....`,
  );
  expect(leftOutSentence([])).toBeUndefined();
});

test("a name that holds the configured key is withheld", async () => {
  const { server } = opened[opened.push(await surfaceFor("organization", { [DEVICE]: named })) - 1] as TestSurface;
  // Not a key's form, but a user can type anything, and the sentence must not repeat it.
  const connection = { host: "127.0.0.1", port: server.port, password: "token" };
  const client = createClient(readConnectionOptions({ connection: connection as never }), passThroughEgress());
  const bounds = { signal: new AbortController().signal, timeoutMs: 5_000 };
  const { dropped } = await client.read("device", { application: "app1", device: "otaa-1" }, bounds);
  client.close();
  expect(dropped).toHaveLength(2);
  expect(dropped).toContain("Key");
  expect(dropped.join()).not.toContain("token");
  expect(dropped.join()).toContain("withheld");
});
