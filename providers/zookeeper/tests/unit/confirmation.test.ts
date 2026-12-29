/** What asks before it runs, and the gate for a read-only connection, over every command of the table. */
import { describe, expect, test } from "bun:test";
import { type CommandName, readCommand, ZOOKEEPER_COMMANDS } from "../../src/command";
import { zookeeperConfirmation } from "../../src/confirmation";
import { refuseWrite } from "../../src/write-policy";

const TEXTS: Readonly<Record<CommandName, string>> = {
  ls: "ls /",
  get: "get /a",
  stat: "stat /a",
  getAcl: "getAcl /a",
  getAllChildrenNumber: "getAllChildrenNumber /a",
  whoami: "whoami",
  create: "create /a x",
  set: "set /a x",
  delete: "delete /a",
  setAcl: "setAcl /a world:anyone:r",
};
const NAMES = Object.keys(ZOOKEEPER_COMMANDS) as CommandName[];

describe.each(NAMES)("%s", (name) => {
  const asks = ["set", "delete", "setAcl"].includes(name);
  const { writes } = ZOOKEEPER_COMMANDS[name];

  test(asks ? "asks first" : "does not ask", () => {
    expect(zookeeperConfirmation(TEXTS[name])).toEqual({ kind: "operations", operations: asks ? [name] : [] });
  });

  test(writes ? "is refused on a read-only connection" : "runs on a read-only connection", () => {
    const sentence = `This connection is read-only, and ${name} writes. Nothing was sent.`;
    const command = readCommand(TEXTS[name]);
    if ("refusal" in command) throw new Error(command.refusal);
    expect(refuseWrite(command, true)).toBe(writes ? sentence : undefined);
    expect(refuseWrite(command, false)).toBeUndefined();
    const reading = zookeeperConfirmation(TEXTS[name], { readOnly: true, fields: {}, withheld: [] });
    expect(reading).toEqual(writes ? { kind: "refusal", sentence } : { kind: "operations", operations: [] });
  });
});

test("a text that cannot be read is refused, in one line", () => {
  expect(zookeeperConfirmation("delete")).toEqual({
    kind: "refusal",
    sentence: "Write delete [-v <version>] <path>. Flags stand before the path. Nothing was sent.",
  });
  for (const text of ["set /a x; delete /a", "set /a \u2028 'x", "deleteall /a", "\u202edelete /a"]) {
    const reading = zookeeperConfirmation(text);
    if (reading.kind !== "refusal") throw new Error("expected a refusal");
    expect(reading.sentence).not.toMatch(/[\n\u2028\u202e]/);
  }
});
