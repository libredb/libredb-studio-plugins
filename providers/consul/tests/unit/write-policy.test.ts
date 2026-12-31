/** The gate in front of every write: each command that writes, and none that reads. */
import { expect, test } from "bun:test";
import { CONSUL_COMMANDS, type EditorCommand } from "../../src/command";
import { refuseWrite } from "../../src/write-policy";

test("a read-only connection refuses each command that writes, and no other", () => {
  for (const [name, { writes }] of Object.entries(CONSUL_COMMANDS)) {
    const command = { name, writes } as EditorCommand;
    expect(refuseWrite(command, false)).toBeUndefined();
    expect(refuseWrite(command, true)).toBe(
      name === "kv put" || name === "kv delete" ? `This connection is read-only, and ${name} writes.` : undefined,
    );
  }
});
