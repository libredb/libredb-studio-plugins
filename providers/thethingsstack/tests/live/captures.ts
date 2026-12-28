/**
 * Writes the fixtures the package's tests replay: the server's answers to the package's own routes, as it sent them.
 * An API key's id is replaced, since it names a key, and so is the token of each uplink, which a scan for secrets takes
 * for one; nothing else is, and nothing is added.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAIN_HOST_TEST, requestTarget, type RouteId, type RouteIds, THETHINGSSTACK_ROUTES } from "../../src/routes";
import type { Seeded } from "./seed";
import type { Stack } from "./stack";

const DIRECTORY = join(import.meta.dir, "..", "fixtures", "thethingsstack-3.37.0");

const OWNERS = ["application", "gateway", "organization", "user", "administrator"] as const;

/** Each captured request: the route, its ids and the key it is sent with. */
const REQUESTS: readonly (readonly [RouteId, RouteIds, "application" | "gateway" | "organization"])[] = [
  ["applications", {}, "organization"],
  ["application", { application: "app1" }, "application"],
  ["devices", { application: "app1" }, "application"],
  ...["otaa-1", "abp-2", "abp-3", "is-only"].flatMap((device) =>
    (["device", "networkDevice", "applicationDevice"] as const).map(
      (route) => [route, { application: "app1", device }, "application"] as const,
    ),
  ),
  ["gateways", {}, "organization"],
  ["gateway", { gateway: "gw1" }, "gateway"],
  ["gateway", { gateway: "gw-never" }, "organization"],
  ["gatewayConnection", { gateway: "gw1" }, "gateway"],
  ["gatewayConnection", { gateway: "gw-never" }, "organization"],
  ["gateway", { gateway: "gw-gone" }, "organization"],
  ["gatewayConnection", { gateway: "gw-gone" }, "organization"],
];

/** Requests the server refuses, by what is wrong with each; a key that is no owner's name is sent as it stands. */
const REFUSED: readonly (readonly [string, RouteId, RouteIds, string])[] = [
  ["no such device", "device", { application: "app1", device: "nope" }, "application"],
  ["no such application", "application", { application: "nope" }, "administrator"],
  ["no such gateway", "gateway", { gateway: "nope" }, "administrator"],
  ["another application", "devices", { application: "app2" }, "application"],
  ["the main host's test for a narrow key", "networkDevice", MAIN_HOST_TEST, "gateway"],
  ["the main host's test for an administrator", "networkDevice", MAIN_HOST_TEST, "administrator"],
  ["a missing right", "devices", { application: "app1" }, "applicationInfo"],
  [
    "a missing right in the Network Server",
    "networkDevice",
    { application: "app1", device: "otaa-1" },
    "applicationInfo",
  ],
  ["another kind of key", "gateway", { gateway: "gw1" }, "application"],
  ["a gateway's connection", "gatewayConnection", { gateway: "gw1" }, "application"],
  ["a key of another form", "authInfo", {}, "mistyped"],
  ["an unknown key", "authInfo", {}, `NNSXS.${"A".repeat(39)}.${"A".repeat(52)}`],
];

/** A copy of an answer with a plain word for each uplink's token. */
function withoutTokens(body: unknown): unknown {
  return JSON.parse(
    JSON.stringify(body, (name, value: unknown) => (name === "uplink_token" ? "made-uplink-token" : value)),
  );
}

export async function capture(stack: Stack, { keys }: Seeded): Promise<void> {
  const ask = async (route: RouteId, ids: RouteIds, key: string) => {
    const order = THETHINGSSTACK_ROUTES[route].orders?.[0];
    const { pathname, params } = requestTarget(
      route,
      ids,
      order === undefined ? undefined : { limit: 1_000, page: 1, order },
    );
    const response = await fetch(`http://127.0.0.1:${stack.httpPort}${pathname}?${params}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    const total = response.headers.get("x-total-count");
    return {
      path: pathname.replace("/api/v3", ""),
      status: response.status,
      ...(total === null ? {} : { total: Number(total) }),
      body: withoutTokens(await response.json()),
    };
  };
  const answers: Record<string, object> = {};
  for (const [route, ids, owner] of REQUESTS) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order of the file.
    const { path, ...answer } = await ask(route, ids, keys[owner]);
    answers[path] = answer;
  }
  const authInfo: Record<string, unknown> = {};
  for (const owner of OWNERS) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { body } = await ask("authInfo", {}, keys[owner]);
    (body as { api_key: { api_key: { id: string } } }).api_key.api_key.id = "KEYID";
    authInfo[owner] = body;
  }
  const refusals: Record<string, object> = {};
  for (const [what, route, ids, key] of REFUSED) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { path: _path, ...answer } = await ask(route, ids, keys[key as keyof typeof keys] ?? key);
    refusals[what] = { route, ids, ...answer };
  }
  mkdirSync(DIRECTORY, { recursive: true });
  const write = (name: string, content: object) =>
    writeFileSync(join(DIRECTORY, name), `${JSON.stringify(content, null, 2)}\n`);
  write("answers.json", answers);
  write("auth-info.json", authInfo);
  write("refusals.json", refusals);
}
