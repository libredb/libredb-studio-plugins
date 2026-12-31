/** Every socket dials through the host's egress service, to the address the connection's kind gives and to no other. */
import { afterEach, expect, test } from "bun:test";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { egressLookupSource, isEgressRefusal, NO_EGRESS_SERVICE } from "../../src/egress";
import { spannerProviderImpl } from "../../src/provider";
import { ACCESS_TOKEN, authorizedUser, serviceAccount } from "../helpers/credentials";
import { startSpanner, stopServers, table } from "../helpers/fake-spanner";
import { callContext, emulatorAt, openContext, opened, refusalOf } from "../helpers/served";

const VARIABLES = {
  SPANNER_EMULATOR_HOST: "127.0.0.1:1",
  GOOGLE_APPLICATION_CREDENTIALS: "/nowhere/key.json",
  GOOGLE_CLOUD_PROJECT: "another-project",
  https_proxy: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  grpc_proxy: "http://127.0.0.1:1",
  no_grpc_proxy: "",
};
/** The two addresses a credential goes to; the channel asks for its own when it is made. */
const GOOGLE = ["spanner.googleapis.com", "oauth2.googleapis.com"];
const before = Object.fromEntries(Object.keys(VARIABLES).map((name) => [name, process.env[name]]));
afterEach(() => {
  stopServers();
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** A service that refuses every host, each refusal its own error, and keeps what it was asked for. */
function refusing(): { readonly egress: SocketEgress; readonly asked: string[]; readonly refusal: Error } {
  const asked: string[] = [];
  const refusal = new Error("blocked by this Studio");
  const lookup = (host: string) => {
    asked.push(host);
    return ((_name: string, _options: unknown, callback: (error: Error) => void) =>
      callback(refusal)) as unknown as ReturnType<SocketEgress["lookup"]>;
  };
  return { egress: { lookup }, asked, refusal };
}

test.each([
  ["an access token", ACCESS_TOKEN, "spanner.googleapis.com"],
  ["a service account key", serviceAccount(), "oauth2.googleapis.com"],
  ["an authorized user", authorizedUser(), "oauth2.googleapis.com"],
])("%s asks for Google's own addresses alone, whatever the environment says", async (_what, password, host) => {
  Object.assign(process.env, VARIABLES);
  const { egress, asked, refusal } = refusing();
  const error = await Promise.resolve(
    spannerProviderImpl().open(openContext({ connection: { password }, egress })),
  ).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(asked).toContain(host);
  expect(asked.filter((each) => !GOOGLE.includes(each))).toEqual([]);
  // The host's own refusal is told as it is, not as a fault of Google's.
  expect(error).toBe(refusal);
});

test("a key file that names another address is refused before a socket exists, and the address is not asked for", async () => {
  const { egress, asked } = refusing();
  for (const token_uri of ["https://attacker.example/token", "http://oauth2.googleapis.com/token", ""]) {
    const password = serviceAccount({ token_uri });
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    const told = await refusalOf(
      Promise.resolve(spannerProviderImpl().open(openContext({ connection: { password }, egress }))),
    );
    expect(told.kind).toBe("config");
  }
  expect(asked).toEqual([]);
});

test("an emulator is asked for by the typed address alone, whatever the environment says", async () => {
  Object.assign(process.env, VARIABLES);
  const { fake, impl, session } = await opened();
  await impl.health(session, callContext());
  expect(fake.received.length).toBeGreaterThan(0);
  expect(fake.received.every(({ metadata }) => !("authorization" in metadata))).toBe(true);
});

test("a credential beside an emulator's address dials neither", async () => {
  const fake = await startSpanner({ answer: () => table({ v: "STRING" }, [["GOOGLE_STANDARD_SQL"]]) });
  for (const password of [ACCESS_TOKEN, serviceAccount(), authorizedUser(), "x"]) {
    for (const authMethod of ["emulator", "google"]) {
      const { egress, asked } = refusing();
      const connection = { ...emulatorAt(fake.port), authMethod, password };
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const told = await refusalOf(Promise.resolve(spannerProviderImpl().open(openContext({ connection, egress }))));
      expect(told.kind).toBe("config");
      expect(told.message).not.toContain(password.slice(0, 20) === "x" ? "\u0000" : password.slice(0, 20));
      expect(asked).toEqual([]);
    }
  }
  expect(fake.received).toEqual([]);
});

test("a call without the service is refused, and a name nobody answers is no refusal of the service", () => {
  expect(() => egressLookupSource(undefined)).toThrow(NO_EGRESS_SERVICE);
  const unknown = Object.assign(new Error("ENOTFOUND"), { syscall: "getaddrinfo" });
  const blocked = new Error("blocked");
  for (const [error, isRefusal] of [
    [unknown, false],
    [blocked, true],
  ] as const) {
    const lookup = egressLookupSource({
      lookup: () => ((_n: string, _o: unknown, callback: (each: Error) => void) => callback(error)) as never,
    })("a.test") as unknown as (name: string, options: object, callback: () => void) => void;
    lookup("a.test", {}, () => undefined);
    expect(isEgressRefusal(error)).toBe(isRefusal);
  }
  const thrown = new Error("no literal");
  const source = egressLookupSource({
    lookup: () => {
      throw thrown;
    },
  });
  expect(() => source("10.0.0.1")).toThrow(thrown);
  expect(isEgressRefusal(thrown)).toBe(true);
});
