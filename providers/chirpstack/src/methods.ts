/**
 * The gRPC methods this package can call, by service: reads, and none that answers a key.
 *
 * This table is what makes the package read only. The generator (scripts/generate-chirpstack-descriptor.mjs) prunes
 * ChirpStack's API to it, so the descriptor the gRPC client builds its stub from holds no other method, and a write
 * cannot be encoded whatever the API key allows. The table also leaves out reads that answer key material:
 * `DeviceService.GetKeys` (root keys), `DeviceService.GetActivation` (session keys), `MulticastGroupService.Get` (the
 * group's keys) and every integration read (credentials). ChirpStack 4.20.2 answers all of them to a read-only API key.
 */
export const CHIRPSTACK_READ_METHODS = Object.freeze({
  TenantService: Object.freeze(["Get", "List"] as const),
  ApplicationService: Object.freeze(["List"] as const),
  DeviceProfileService: Object.freeze(["Get", "List"] as const),
  DeviceService: Object.freeze(["Get", "List", "GetMetrics", "GetLinkMetrics", "GetQueue"] as const),
  GatewayService: Object.freeze(["Get", "List", "GetMetrics"] as const),
  MulticastGroupService: Object.freeze(["List"] as const),
  InternalService: Object.freeze([
    "GetDevicesSummary",
    "GetGatewaysSummary",
    "StreamDeviceEvents",
    "StreamDeviceFrames",
    "StreamGatewayFrames",
  ] as const),
});

type ReadMethods = typeof CHIRPSTACK_READ_METHODS;

/** One method of the table, as `<Service>.<Method>`. */
export type ChirpstackMethod = {
  [Service in keyof ReadMethods]: `${Service}.${ReadMethods[Service][number]}`;
}[keyof ReadMethods];
