import { describe, expect, test } from "bun:test";
import { ChirpstackFailure } from "../../src/errors";
import { readSource } from "../../src/source";
import { IDS } from "../helpers/captured";
import { captures } from "../helpers/reads";

const { tenant, application } = IDS;
const text = (part: object | undefined) => (part as { readonly text: string }).text;

describe("the source of an object", () => {
  test("a device's record, its times readable and its variables by name alone", async () => {
    const { reads } = await captures();
    const { parts } = await readSource(reads, [tenant, application, IDS.device], "device");
    expect(parts[0]).toMatchObject({ id: "details", language: "json", form: "partial", origin: "rendered" });
    expect(parts[1]).toEqual({
      id: "left-out",
      label: "Left out",
      unavailable: "The values of the device's variables were left out.",
      statement: true,
    });
    expect(parts).toHaveLength(2);
    const shown = JSON.parse(text(parts[0]));
    expect(shown.device).toMatchObject({ dev_eui: IDS.device, name: "freezer-1", variables: ["door_code"] });
    expect(shown.created_at).toMatch(/^\d{4}-.*Z$/);
  });

  test("a part a field was dropped from is not complete, and the document names the field", async () => {
    const tags = { asset_key: "A-17", rack: "7" };
    const { reads } = await captures(undefined, { "DeviceService.Get": { device: { name: "freezer-1", tags } } });
    const { parts } = await readSource(reads, [tenant, application, IDS.device], "device");
    expect(JSON.parse(text(parts[0])).device.tags).toEqual({ rack: "7" });
    expect(parts[0]).toHaveProperty("form", "partial");
    expect(parts[1]).toMatchObject({
      unavailable: "Fields that carry keys were left out: asset_key.",
      statement: true,
    });
    const profile = await captures(undefined, {
      "DeviceProfileService.Get": { device_profile: { payload_codec_script: "return 1", tags } },
    });
    const source = await readSource(profile.reads, [tenant, IDS.profile], "device_profile");
    expect(source.parts.map((part) => [part.id, (part as { form?: string }).form])).toEqual([
      ["codec", "complete"],
      ["settings", "partial"],
      ["left-out", undefined],
    ]);
  });

  test("a gateway's record", async () => {
    const { reads } = await captures();
    const { parts } = await readSource(reads, [tenant, IDS.gateway], "gateway");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toHaveProperty("form", "complete");
    expect(JSON.parse(text(parts[0])).gateway).toMatchObject({ gateway_id: IDS.gateway, name: "mast-1" });
  });

  test("a device profile's codec as stored, and its settings without it", async () => {
    const { reads } = await captures();
    const { parts } = await readSource(reads, [tenant, IDS.sharedProfile], "device_profile");
    expect(parts.map(({ id }) => id)).toEqual(["codec", "settings"]);
    expect(parts[0]).toMatchObject({ language: "javascript", origin: "stored" });
    expect(text(parts[0])).toStartWith("// Decodes a temperature");
    const { device_profile } = JSON.parse(text(parts[1]));
    expect(device_profile).toMatchObject({ name: "shared-otaa", region: "EU868" });
    expect(device_profile).not.toHaveProperty("payload_codec_script");
  });

  test("a profile with no codec says so in place of an empty text", async () => {
    const { reads } = await captures(undefined, {
      "DeviceProfileService.Get": { device_profile: { id: IDS.profile, payload_codec_script: "" } },
    });
    const { parts } = await readSource(reads, [tenant, IDS.profile], "device_profile");
    expect(parts[0]).toEqual({
      id: "codec",
      label: "Codec",
      unavailable: "This profile has no codec script.",
      statement: true,
    });
  });

  test("a multicast group's list entry: the call that answers its keys is never made", async () => {
    const { reads, server } = await captures();
    const { parts } = await readSource(reads, [tenant, application, IDS.multicastGroup], "multicast_group");
    expect(JSON.parse(text(parts[0]))).toMatchObject({ name: "valves", group_type: "CLASS_C" });
    expect(server.received.map(({ method }) => method)).toEqual(["MulticastGroupService.List"]);
  });

  test("a group the list no longer holds, and a kind the path is not, are errors", async () => {
    const { reads, server } = await captures();
    const gone = readSource(reads, [tenant, application, IDS.tenant], "multicast_group");
    expect(await gone.catch((error: unknown) => (error as Error).message)).toBe("ChirpStack has no such object.");
    const calls = server.received.length;
    const wrong = readSource(reads, [tenant, IDS.gateway], "device");
    expect(await wrong.catch((error: unknown) => error)).toBeInstanceOf(ChirpstackFailure);
    expect(server.received).toHaveLength(calls);
  });

  test("a text past the source bound is cut and marked", async () => {
    const { reads } = await captures(undefined, {
      "DeviceProfileService.Get": { device_profile: { payload_codec_script: "x".repeat(1_000_100) } },
    });
    const { parts } = await readSource(reads, [tenant, IDS.profile], "device_profile");
    expect(text(parts[0])).toHaveLength(1_000_000);
    expect(parts[0]).toHaveProperty("truncated.limit", 1_000_000);
  });
});
