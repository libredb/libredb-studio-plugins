/**
 * The source of an object: what ChirpStack answers for it, printed as JSON with its times readable, and a device
 * profile's codec as its author wrote it. No key is in one: the client drops them before an answer reaches this module,
 * and a multicast group is shown from its list entry, since the call that reads one group answers its session keys. A
 * document that lost a field says which in a part of its own, and its printed part is then not marked complete.
 */
import { applySourceBound, type ObjectSourceDocument, SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import type { ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { ChirpstackFailure } from "./errors";
import { listRows } from "./objects";
import { type ObjectPlace, readObjectPath } from "./paths";
import type { Reads } from "./reads";
import { withReadableTimes } from "./time";

type Parts = ObjectSourceDocument["parts"];

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const text = JSON.stringify(withReadableTimes(value), null, 2);
  return {
    id,
    label,
    ...applySourceBound(text, SOURCE_CHARACTER_LIMIT),
    language: "json",
    form: "complete",
    origin: "rendered",
  };
}

const details = (value: unknown): Parts => [rendered("details", "Details", value)];

/** `parts` with a statement of what was left out of them, if anything was, and none of the printed ones complete. */
function withLeftOut(parts: Parts, sentences: readonly (string | undefined)[]): Parts {
  const sentence = sentences.filter((said) => said !== undefined).join(" ");
  if (sentence === "") return parts;
  const mark = (part: ObjectSourcePart): ObjectSourcePart =>
    "origin" in part && part.origin === "rendered" ? { ...part, form: "partial" } : part;
  const [first, ...rest] = parts;
  const statement = { id: "left-out", label: "Left out", unavailable: sentence, statement: true } as const;
  return [mark(first), ...rest.map(mark), statement];
}

async function profileParts(reads: Reads, id: string): Promise<Parts> {
  const { device_profile, ...answer } = await reads.call("DeviceProfileService.Get", { id });
  const { payload_codec_script: script = "", ...settings } = device_profile ?? {};
  const codec: ObjectSourcePart =
    script.trim() === ""
      ? { id: "codec", label: "Codec", unavailable: "This profile has no codec script.", statement: true }
      : {
          id: "codec",
          label: "Codec",
          ...applySourceBound(script, SOURCE_CHARACTER_LIMIT),
          language: "javascript",
          form: "complete",
          origin: "stored",
        };
  return withLeftOut(
    [codec, rendered("settings", "Settings", { device_profile: settings, ...answer })],
    [reads.leftOut()],
  );
}

async function deviceParts(reads: Reads, id: string): Promise<Parts> {
  const answer = await reads.call("DeviceService.Get", { dev_eui: id });
  const variables = answer.device?.variables ?? [];
  return withLeftOut(details(answer), [
    variables.length > 0 ? "The values of the device's variables were left out." : undefined,
    reads.leftOut(),
  ]);
}

async function groupParts(reads: Reads, place: ObjectPlace): Promise<Parts> {
  const groups = await listRows(reads, "MulticastGroupService.List", { application_id: place.application });
  const group = groups.find(({ id }) => id === place.id);
  if (group === undefined) throw new ChirpstackFailure("query", "ChirpStack has no such object.");
  return withLeftOut(details(group), [reads.leftOut()]);
}

async function partsOf(reads: Reads, place: ObjectPlace): Promise<Parts> {
  switch (place.kind) {
    case "device":
      return deviceParts(reads, place.id);
    case "gateway":
      return withLeftOut(details(await reads.call("GatewayService.Get", { gateway_id: place.id })), [reads.leftOut()]);
    case "device_profile":
      return profileParts(reads, place.id);
    case "multicast_group":
      return groupParts(reads, place);
  }
}

/** The source document of the object `path` names. */
export async function readSource(reads: Reads, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const place = readObjectPath(path);
  if (place === undefined || place.kind !== kind)
    throw new ChirpstackFailure("query", `This path names no ChirpStack "${kind}"; nothing was sent.`);
  return { path, kind, parts: await partsOf(reads, place) };
}
