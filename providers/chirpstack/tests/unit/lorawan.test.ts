/** The live check's radio side: its AES-CMAC against RFC 4493's own examples, and the two frames it builds. */
import { describe, expect, test } from "bun:test";
import { cmac, joinRequest, uplink } from "../live/lorawan";

const hex = (text: string) => Buffer.from(text.replaceAll(" ", ""), "hex");
const KEY = hex("2b7e151628aed2a6abf7158809cf4f3c");
const MESSAGE = hex(
  "6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710",
);

describe("the live check's LoRaWAN frames", () => {
  test("AES-CMAC answers RFC 4493's four examples", () => {
    for (const [length, mac] of [
      [0, "bb1d6929e95937287fa37d129b756746"],
      [16, "070a16b46b4d4144f79bdd9dd04a287c"],
      [40, "dfa66747de9ae63030ca32611497c827"],
      [64, "51f0bebf7e3b9d92fc49741779363cfe"],
    ] as const)
      expect(cmac(KEY, MESSAGE.subarray(0, length)).toString("hex")).toBe(mac);
  });

  test("an uplink and a join request hold their addresses least significant byte first", () => {
    const keys = { devAddr: "01020304", nwkSKey: KEY.toString("hex"), appSKey: KEY.toString("hex") };
    const frame = uplink({ ...keys, fCnt: 1, fPort: 2, data: hex("00d25a") });
    expect(frame.subarray(0, 9).toString("hex")).toBe("400403020100010002");
    expect(frame).toHaveLength(9 + 3 + 4);
    const join = joinRequest({
      joinEui: "0000000000000001",
      devEui: "0202020202020203",
      devNonce: 1,
      appKey: keys.appSKey,
    });
    expect(join.subarray(0, 19).toString("hex")).toBe("00010000000000000003020202020202020100");
    expect(join).toHaveLength(23);
  });
});
