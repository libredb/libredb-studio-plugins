/**
 * What the live check writes to its own ChirpStack before the package opens it: two tenants, their applications, device
 * profiles, devices, gateways and a multicast group, one key of each kind, then traffic from one gateway. Every key and
 * secret is random, so finding one in an answer is finding that key.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { FixtureClient } from "./fixture-client";
import { joinRequest, packetForwarder, uplink } from "./lorawan";
import type { Stack } from "./stack";

const CODEC = `// Decodes a temperature in tenths of a degree and a battery percentage.
function decodeUplink(input) {
  const [high, low, battery] = input.bytes;
  return { data: { temperature: ((high << 8) | low) / 10, battery } };
}
`;
const JOIN_EUI = "0000000000000001";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type Seed = Awaited<ReturnType<typeof seedChirpstack>>;

export async function seedChirpstack(client: FixtureClient, stack: Stack) {
  const { jwt } = (await client.call("InternalService.Login", { email: "admin", password: "admin" })) as {
    jwt: string;
  };
  const write = (method: string, request: object) => client.call(method, request, jwt);
  const create = async (method: string, request: object) => String((await write(method, request)).id);
  const secret = () => randomBytes(16).toString("hex");
  const secrets = {
    nwkSKey: secret(),
    appSKey: secret(),
    appKey: secret(),
    multicastNwkSKey: secret(),
    multicastAppSKey: secret(),
    variable: secret(),
  };

  const tenantOf = (name: string) => {
    const limits = { can_have_gateways: true, max_gateway_count: 10, max_device_count: 1_000 };
    return create("TenantService.Create", { tenant: { name, description: `${name} network`, ...limits } });
  };
  const tenant = await tenantOf("Harbour");
  const otherTenant = await tenantOf("Orchard");
  const applicationOf = (name: string, tenant_id: string) =>
    create("ApplicationService.Create", { application: { name, description: name, tenant_id } });
  const application = await applicationOf("cold-store", tenant);
  const otherApplication = await applicationOf("metering", tenant);
  const profileOf = (name: string, tenant_id: string, supports_otaa: boolean) => {
    const version = { region: "EU868", mac_version: "LORAWAN_1_0_3", reg_params_revision: "A" };
    const codec = { payload_codec_runtime: "JS", payload_codec_script: CODEC, adr_algorithm_id: "default" };
    const measured = {
      auto_detect_measurements: true,
      measurements: {
        temperature: { name: "Temperature", kind: "GAUGE" },
        battery: { name: "Battery", kind: "GAUGE" },
      },
    };
    const timing = {
      uplink_interval: 3_600,
      device_status_req_interval: 1,
      abp_rx1_delay: 1,
      abp_rx2_freq: 869_525_000,
    };
    const identity = { name, description: name, tenant_id, supports_otaa };
    return create("DeviceProfileService.Create", {
      device_profile: { ...identity, ...version, ...codec, ...measured, ...timing },
    });
  };
  const profile = await profileOf("abp-sensor", tenant, false);
  const joiningProfile = await profileOf("otaa-sensor", tenant, true);
  const sharedProfile = await profileOf("shared-otaa", "", true);

  const ids = {
    tenant,
    otherTenant,
    application,
    otherApplication,
    profile,
    joiningProfile,
    sharedProfile,
    device: "0101010101010101",
    joinedDevice: "0a0b0c0d0e0f0a0b",
    quietDevice: "0303030303030303",
    unknownDevice: "dddddddddddddddd",
    gateway: "0102030405060708",
    silentGateway: "0807060504030201",
  };
  const deviceOf = (dev_eui: string, name: string, device_profile_id: string) => {
    const variables = { door_code: secrets.variable };
    const identity = { dev_eui, name, description: name, application_id: application, join_eui: JOIN_EUI };
    return write("DeviceService.Create", {
      device: { ...identity, device_profile_id, variables, tags: { rack: "7" } },
    });
  };
  await deviceOf(ids.device, "freezer-1", profile);
  await deviceOf(ids.joinedDevice, "freezer-2", joiningProfile);
  await deviceOf(ids.quietDevice, "quiet-1", joiningProfile);
  const devAddr = "01020304";
  const { nwkSKey, appSKey, appKey } = secrets;
  const network = { nwk_s_enc_key: nwkSKey, s_nwk_s_int_key: nwkSKey, f_nwk_s_int_key: nwkSKey };
  await write("DeviceService.Activate", {
    device_activation: { dev_eui: ids.device, dev_addr: devAddr, app_s_key: appSKey, ...network },
  });
  await write("DeviceService.CreateKeys", { device_keys: { dev_eui: ids.joinedDevice, nwk_key: appKey } });
  const location = { latitude: 53.5, longitude: 9.9, altitude: 12, source: "CONFIG" };
  const mast = { tenant_id: tenant, stats_interval: 30 };
  await write("GatewayService.Create", {
    gateway: { ...mast, gateway_id: ids.gateway, name: "mast-1", description: "north mast", location },
  });
  await write("GatewayService.Create", {
    gateway: { ...mast, gateway_id: ids.silentGateway, name: "mast-2", description: "never seen" },
  });
  const multicastGroup = await create("MulticastGroupService.Create", {
    multicast_group: {
      name: "valves",
      application_id: application,
      region: "EU868",
      mc_addr: "05060708",
      mc_nwk_s_key: secrets.multicastNwkSKey,
      mc_app_s_key: secrets.multicastAppSKey,
      group_type: "CLASS_C",
      frequency: 869_525_000,
      class_c_scheduling_type: "DELAY",
    },
  });

  const keyOf = async (name: string, scope: object) => {
    const { id, token } = await write("InternalService.CreateApiKey", { api_key: { name, ...scope } });
    return { id, token: String(token) };
  };
  const revoked = await keyOf("revoked", { tenant_id: tenant, is_read_only: true });
  await write("InternalService.DeleteApiKey", { id: revoked.id });
  const keys = {
    tenant: (await keyOf("tenant", { tenant_id: tenant, is_read_only: true })).token,
    admin: (await keyOf("admin", { is_admin: true, is_read_only: true })).token,
    login: jwt,
    revoked: revoked.token,
  };

  // Six uplinks with a downlink in between, then a join, as the gateway hears them.
  const forwarder = packetForwarder(stack.udp, ids.gateway);
  await forwarder.pull();
  await forwarder.stat();
  await pause(500);
  const enqueue = (item: object) => write("DeviceService.Enqueue", { queue_item: { dev_eui: ids.device, ...item } });
  for (let fCnt = 0; fCnt < 6; fCnt++) {
    if (fCnt === 4) await enqueue({ f_port: 10, data: Buffer.from("01", "hex") });
    const data = Buffer.from([0, 210 + fCnt, 90 - fCnt]);
    // The last one answers the server's status request: battery 200 of 254, margin 10.
    const fOpts = fCnt === 5 ? Buffer.from([0x06, 200, 10]) : Buffer.alloc(0);
    const radio = { freq: [868.1, 868.3, 868.5][fCnt % 3] as number, rssi: -42 - fCnt, lsnr: 7.5 - fCnt / 2 };
    await forwarder.push(uplink({ devAddr, nwkSKey, appSKey, fCnt, fPort: 2, data, fOpts }), radio);
    await pause(700);
  }
  await forwarder.push(joinRequest({ joinEui: JOIN_EUI, devEui: ids.joinedDevice, devNonce: 1, appKey }));
  await pause(1_500);
  await forwarder.stat();
  await enqueue({ f_port: 11, data: Buffer.from("01", "hex") });
  await enqueue({ f_port: 12, data: Buffer.from("c0ffee", "hex"), confirmed: true });
  await pause(500);
  forwarder.close();
  // The session keys the join made, which only the server knows.
  const { device_activation: joined } = (await write("DeviceService.GetActivation", { dev_eui: ids.joinedDevice })) as {
    device_activation: { readonly app_s_key: string; readonly nwk_s_enc_key: string };
  };
  return {
    ids: { ...ids, multicastGroup, unknownApplication: randomUUID() },
    keys,
    secrets: { ...secrets, joinedAppSKey: joined.app_s_key, joinedNwkSKey: joined.nwk_s_enc_key },
  };
}
