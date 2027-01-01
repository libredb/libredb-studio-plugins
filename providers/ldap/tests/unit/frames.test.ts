import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import { FrameReader } from "../../src/frames";
import { int, tlv } from "../helpers/ldap-server";

const ONE = tlv(0x30, int(1), tlv(0x04, "first"));
const TWO = tlv(0x30, int(2), tlv(0x04, "s".repeat(300)));

function fed(chunks: readonly Buffer[]): readonly string[] {
  const reader = new FrameReader();
  const frames = chunks.flatMap((chunk) => [...reader.feed(chunk)]);
  expect(reader.isEmpty).toBeTrue();
  return frames.map((frame) => frame.toString("hex"));
}

describe("messages", () => {
  const both = Buffer.concat([ONE, TWO]);
  const whole = [ONE, TWO].map((each) => each.toString("hex"));

  test("come out whole from any cut of their bytes", () => {
    expect(fed([both])).toEqual(whole);
    for (let at = 1; at < both.length; at += 1) expect(fed([both.subarray(0, at), both.subarray(at)])).toEqual(whole);
    expect(fed(Array.from(both, (byte) => Buffer.from([byte])))).toEqual(whole);
  });

  test("an answer that is not whole stays held", () => {
    const reader = new FrameReader();
    expect([...reader.feed(ONE.subarray(0, 4))]).toEqual([]);
    expect(reader.isEmpty).toBeFalse();
  });
});

describe("a header is judged before its bytes are there", () => {
  const stated = (length: number): Buffer => {
    const head = Buffer.from([0x30, 0x84, 0, 0, 0, 0]);
    head.writeUInt32BE(length, 2);
    return head;
  };

  test("a message of 16 MiB is waited for, and one byte more is refused", () => {
    expect([...new FrameReader().feed(stated(BOUNDS.messageBytes - 6))]).toEqual([]);
    expect(() => [...new FrameReader().feed(stated(BOUNDS.messageBytes - 5))]).toThrow("larger than 16 MiB");
    expect(() => [...new FrameReader().feed(stated(0xffff_ffff))]).toThrow("larger than 16 MiB");
  });

  test.each(["HTTP/1.1 400 Bad Request", "220 mail ready\r\n", "\x15\x03\x01\x00\x02"])(
    "%j is no answer of LDAP",
    (text) => {
      expect(() => [...new FrameReader().feed(Buffer.from(text, "latin1"))]).toThrow("This is no LDAP server");
    },
  );
});
