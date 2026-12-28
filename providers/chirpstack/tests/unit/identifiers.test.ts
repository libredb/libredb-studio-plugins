import { describe, expect, test } from "bun:test";
import { readEui, readUuid } from "../../src/identifiers";

describe("identifiers", () => {
  test("a DevEUI or a gateway id is 16 hexadecimal characters in either case, answered in lower case", () => {
    expect(readEui("0a0b0c0d0e0f0a0b")).toBe("0a0b0c0d0e0f0a0b");
    // ChirpStack's streams answer nothing, without an error, to the upper-case form.
    expect(readEui("0A0B0C0D0E0F0A0B")).toBe("0a0b0c0d0e0f0a0b");
    for (const text of [
      "",
      "zz",
      "0a0b0c0d0e0f0a0",
      "0a0b0c0d0e0f0a0b0",
      "0a-0b-0c-0d-0e-0f-0a-0b",
      " 0a0b0c0d0e0f0a0b",
    ])
      expect(readEui(text)).toBeUndefined();
    expect(readEui("0a0b0c0d0e0f0a0b\n")).toBeUndefined();
    expect(readEui(101)).toBeUndefined();
  });

  test("every other identifier is a UUID with its hyphens, in either case, answered in lower case", () => {
    expect(readUuid("52F14CD4-c6f1-4fbd-8f87-4025e1d49242")).toBe("52f14cd4-c6f1-4fbd-8f87-4025e1d49242");
    for (const text of [
      "",
      "nope",
      "52f14cd4c6f14fbd8f874025e1d49242",
      "{52f14cd4-c6f1-4fbd-8f87-4025e1d49242}",
      "52f14cd4-c6f1-4fbd-8f87-4025e1d49242\n",
      null,
    ])
      expect(readUuid(text)).toBeUndefined();
  });
});
