/** The commands Studio writes for an object: each is read as the command it is, whatever the name holds. */
import { expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { CONSUL_FUNCTIONS } from "../../src/functions";

const { consulServiceRequest, consulRowAction } = CONSUL_FUNCTIONS.consul;

const NAMES = ["web", "a b", "it's", 'a"b', "'", "-recurse", "--", "$x", "a;b", "a\\b", "#a", "é\n"];

test.each(NAMES)("the name %j reaches its command as it is", (name) => {
  expect(readCommand(consulServiceRequest([name]))).toMatchObject(
    name.includes("\n") ? { refusal: "This name cannot be asked for. Nothing was sent." } : { service: name },
  );
  const read = consulRowAction([name], "read", { kind: "key" });
  expect(readCommand(read)).toMatchObject({ name: "kv get", form: "key", key: name });
  if (name.includes("\n")) return;
  expect(readCommand(consulRowAction([name], "checks", { kind: "service" }))).toMatchObject({
    name: "health checks",
    service: name,
  });
  expect(readCommand(consulRowAction([name], "checks", { kind: "node" }))).toMatchObject({
    name: "health node",
    node: name,
  });
});

test("an action the manifest does not state is none", () => {
  expect(() => consulRowAction(["a"], "read", { kind: "node" })).toThrow("no such action");
  expect(() => consulRowAction(["a"], "toString", { kind: "" })).toThrow("no such action");
});
