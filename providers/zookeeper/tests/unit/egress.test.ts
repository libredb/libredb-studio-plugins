/** Every socket dials through the call's egress service, whose refusal reaches the caller as it is. */
import { expect, test } from "bun:test";
import { egressLookup } from "../../src/egress";
import { isEgressRefusal, ZookeeperError, NO_EGRESS_SERVICE, toThrown } from "../../src/errors";

const refusal = () => Object.assign(new Error("This address is blocked."), { mark: "the host's own" });
const resolver = Object.assign(new Error("getaddrinfo ENOTFOUND x"), { syscall: "getaddrinfo", code: "ENOTFOUND" });

function answering(error: Error) {
  return egressLookup(
    { lookup: () => ((_name: string, _options: unknown, done: (error: Error) => void) => done(error)) as never },
    "db.example",
  );
}
const asked = (lookup: ReturnType<typeof answering>): Promise<unknown> =>
  new Promise((resolve) => lookup("db.example", {}, resolve as never));

test("a call without the service dials nothing", () => {
  expect(() => egressLookup(undefined, "db.example")).toThrow(new ZookeeperError("config", NO_EGRESS_SERVICE));
});

test("a refusal of the service is thrown as the very object, of a literal address and of a resolved one", async () => {
  const literal = refusal();
  const lookup = () => {
    throw literal;
  };
  expect(() => egressLookup({ lookup }, "10.0.0.1")).toThrow(literal);
  expect(toThrown(literal)).toBe(literal);
  const resolved = refusal();
  expect(await asked(answering(resolved))).toBe(resolved);
  expect(toThrown(resolved)).toBe(resolved);
  expect(isEgressRefusal(resolved)).toBe(true);
});

test("a name that is not found is no refusal of the service", async () => {
  expect((await asked(answering(resolver))) === resolver).toBe(true);
  expect(isEgressRefusal(resolver)).toBe(false);
});
