/**
 * Writes tests/fixtures/chirpstack-4.20.2/answers.json: what the live check's ChirpStack answers to each call the tests
 * replay, for the kind of key that asks. A device variable's value is replaced, and a capture that would hold any key or
 * secret of the seed is not written.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { FixtureClient } from "./fixture-client";
import type { Seed } from "./seed";

const FILE = path.resolve(import.meta.dir, "../fixtures/chirpstack-4.20.2/answers.json");
const HOUR_MS = 3_600_000;

type KeyKind = "tenant" | "admin" | "login";
type Asked = readonly [method: string, request: object];

const timestamp = (time: number) => ({ seconds: String(Math.floor(time / 1_000)), nanos: 0 });

export async function captureAnswers(client: FixtureClient, { ids, keys, secrets }: Seed): Promise<string> {
  const { tenant, application, device } = ids;
  const now = Date.now();
  const range = (hours: number) => ({ start: timestamp(now - hours * HOUR_MS), end: timestamp(now) });
  const page = { limit: 1_000 };
  const shared: readonly Asked[] = [
    ["TenantService.Get", { id: tenant }],
    ["TenantService.Get", { id: ids.otherTenant }],
    ["TenantService.List", page],
    ["ApplicationService.List", { tenant_id: tenant, ...page }],
    ["DeviceProfileService.List", { tenant_id: tenant, ...page }],
    ["DeviceProfileService.List", { tenant_id: tenant, tenant_only: true, ...page }],
    ["DeviceProfileService.List", { global_only: true, ...page }],
    ["DeviceProfileService.Get", { id: ids.profile }],
    ["DeviceProfileService.Get", { id: ids.joiningProfile }],
    ["DeviceProfileService.Get", { id: ids.sharedProfile }],
    ["DeviceService.List", { application_id: application, ...page }],
    ["DeviceService.List", { application_id: ids.otherApplication, ...page }],
    ["DeviceService.List", { application_id: ids.unknownApplication, ...page }],
    ["DeviceService.Get", { dev_eui: device }],
    ["DeviceService.Get", { dev_eui: ids.joinedDevice }],
    ["DeviceService.Get", { dev_eui: ids.quietDevice }],
    ["DeviceService.Get", { dev_eui: ids.unknownDevice }],
    ["GatewayService.List", { tenant_id: tenant, ...page }],
    ["GatewayService.Get", { gateway_id: ids.gateway }],
    ["GatewayService.Get", { gateway_id: ids.silentGateway }],
    ["MulticastGroupService.List", { application_id: application, ...page }],
    ["MulticastGroupService.List", { application_id: ids.otherApplication, ...page }],
    ["InternalService.GetDevicesSummary", { tenant_id: tenant }],
    ["InternalService.GetGatewaysSummary", { tenant_id: tenant }],
    ["DeviceService.GetQueue", { dev_eui: device }],
    ["DeviceService.GetMetrics", { dev_eui: device, ...range(4), aggregation: "HOUR" }],
    ["DeviceService.GetLinkMetrics", { dev_eui: device, ...range(2), aggregation: "HOUR" }],
    ["GatewayService.GetMetrics", { gateway_id: ids.gateway, ...range(2), aggregation: "HOUR" }],
  ];
  const asked: Readonly<Record<KeyKind, readonly Asked[]>> = {
    tenant: shared,
    admin: shared,
    login: shared.slice(0, 3),
  };
  const calls: object[] = [];
  for (const key of ["tenant", "admin", "login"] as const)
    for (const [method, request] of asked[key])
      calls.push({ key, method, request, ...(await client.outcome(method, request, keys[key])) });
  const streams: object[] = [];
  for (const [method, request] of [
    ["InternalService.StreamDeviceEvents", { dev_eui: device }],
    ["InternalService.StreamDeviceEvents", { dev_eui: ids.joinedDevice }],
    ["InternalService.StreamDeviceEvents", { dev_eui: ids.quietDevice }],
    ["InternalService.StreamDeviceFrames", { dev_eui: device }],
    ["InternalService.StreamDeviceFrames", { dev_eui: ids.joinedDevice }],
    ["InternalService.StreamGatewayFrames", { gateway_id: ids.gateway }],
  ] as const)
    streams.push({
      key: "tenant",
      method,
      request,
      entries: await client.entries(method, request, keys.tenant, 2_500),
    });

  // Bytes are written in base64, the form the protobuf loader reads them back from.
  const text = JSON.stringify(
    { ids, calls, streams },
    (_name, value: unknown) => {
      const bytes = value as { readonly type?: unknown; readonly data?: number[] } | null;
      return bytes?.type === "Buffer" ? Buffer.from(bytes.data ?? []).toString("base64") : value;
    },
    1,
  ).replaceAll(secrets.variable, "removed");
  for (const [name, secret] of [...Object.entries(secrets), ...Object.entries(keys)])
    if (text.includes(secret)) throw new Error(`The capture holds the seed's ${name}, so it was not written.`);
  writeFileSync(FILE, `${text}\n`);
  return FILE;
}
