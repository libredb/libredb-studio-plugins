/**
 * The package's function table: by engine id, then by the name the manifest states at a function slot. ChirpStack has
 * two, its dialect's request functions: one writes an object's request from its path, the other a row action's.
 */
import { type ObjectPlace, readObjectPath } from "./paths";

function placeOf(path: readonly string[]): ObjectPlace {
  const place = readObjectPath(path);
  if (place === undefined) throw new TypeError("This path names no ChirpStack object");
  return place;
}

/** The read of what an object carries: a device's events, a gateway's frames, and the list a profile or group is in. */
export function chirpstackTreeRequest(path: readonly string[]): string {
  const place = placeOf(path);
  const { tenant, application, id } = place;
  const requests = {
    device: { read: "deviceEvents", device: id },
    gateway: { read: "gatewayFrames", gateway: id },
    device_profile: { read: "deviceProfiles", tenant },
    multicast_group: { read: "multicastGroups", application },
  };
  return JSON.stringify(requests[place.kind], null, 2);
}

/** The request a row's Read events or Read frames opens in a tab and runs. */
function chirpstackRowActionRequest(path: readonly string[], action: string): string {
  const { kind, id } = placeOf(path);
  const request =
    action === "events" && kind === "device"
      ? { read: "deviceEvents", device: id }
      : action === "frames" && kind === "device"
        ? { read: "deviceFrames", device: id }
        : action === "frames" && kind === "gateway"
          ? { read: "gatewayFrames", gateway: id }
          : undefined;
  if (request === undefined)
    throw new TypeError(`ChirpStack's object model declares no row action ${JSON.stringify(action)} for a ${kind}`);
  return JSON.stringify(request, null, 2);
}

export const CHIRPSTACK_FUNCTIONS = Object.freeze({
  chirpstack: Object.freeze({ chirpstackTreeRequest, chirpstackRowActionRequest }),
});
