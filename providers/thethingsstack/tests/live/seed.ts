/**
 * What the live check puts on its server: an organization with one application and three gateways, devices in each state
 * the package tells apart, an API key of each kind, and radio traffic through a simulated gateway. Every value is made
 * up, and every secret is one a check can look for.
 */
import { randomUUID } from "node:crypto";
import { type DeviceSession, dataUp, downFOpts, GatewaySimulator, joinRequest, readJoinAccept } from "./lorawan";
import { makeUserKey, type Stack } from "./stack";

const PLAN = "EU_863_870_TTN";
const JOIN_EUI = "70B3D57ED0000000";
const APP_KEY = "A1".repeat(16);
const NETWORK_KEY = "B2".repeat(16);
const PAYLOAD_KEY = "C3".repeat(16);
const GATEWAY_EUI = "00800000A0001234";
const GONE_EUI = "00800000A0001236";
const FORMATTER = `function decodeUplink(input) {
  if (input.bytes.length < 2) {
    return { errors: ["payload shorter than two bytes"] };
  }
  const temperature = input.bytes[0] / 2;
  const moisture = input.bytes[1];
  return { data: { temperature, moisture }, warnings: temperature > 60 ? ["probe above its range"] : [] };
}
`;
/** Enough devices in one application that a list takes two of the server's pages. */
export const MANY_DEVICES = 1_050;

const APPLICATION_RIGHTS = ["RIGHT_APPLICATION_INFO", "RIGHT_APPLICATION_DEVICES_READ"];
const GATEWAY_RIGHTS = ["RIGHT_GATEWAY_INFO", "RIGHT_GATEWAY_STATUS_READ", "RIGHT_GATEWAY_LOCATION_READ"];
const ORGANIZATION_RIGHTS = [
  "RIGHT_ORGANIZATION_INFO",
  "RIGHT_ORGANIZATION_APPLICATIONS_LIST",
  "RIGHT_ORGANIZATION_GATEWAYS_LIST",
];
const USER_RIGHTS = [
  "RIGHT_USER_INFO",
  "RIGHT_USER_APPLICATIONS_LIST",
  "RIGHT_USER_GATEWAYS_LIST",
  "RIGHT_USER_ORGANIZATIONS_LIST",
];

export interface Seeded {
  readonly keys: {
    readonly application: string;
    readonly applicationInfo: string;
    readonly gateway: string;
    readonly organization: string;
    readonly user: string;
    readonly administrator: string;
    /** Every right there is, so the server would answer it every key. */
    readonly everything: string;
  };
  /** The secrets the server holds, none of which may be in an answer of the package. */
  readonly secrets: readonly string[];
}

type Call = (method: string, path: string, body?: object, key?: string) => Promise<Record<string, unknown>>;

function apiOf(stack: Stack): Call {
  return async (method, path, body, key = stack.bootstrapKey) => {
    const response = await fetch(`http://127.0.0.1:${stack.httpPort}/api/v3${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 500)}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
}

interface DeviceSeed {
  readonly id: string;
  readonly eui: string;
  /** Given for a device activated by personalisation; one without joins over the air. */
  readonly address?: string;
  /** Registered with the Identity Server and no other. */
  readonly identityOnly?: boolean;
}

/** One device of `app1` in each registry it belongs to. */
async function addDevice(api: Call, { id, eui, address, identityOnly = false }: DeviceSeed): Promise<void> {
  const ids = { device_id: id, dev_eui: eui, join_eui: JOIN_EUI, application_ids: { application_id: "app1" } };
  const paths = ["ids.device_id", "ids.dev_eui", "ids.join_eui", "ids.application_ids"];
  const put = (server: string, device: object, fields: readonly string[]) =>
    api("PUT", `/${server}/applications/app1/devices/${id}`, {
      end_device: { ids, ...device },
      field_mask: { paths: [...paths, ...fields] },
    });
  await api("POST", "/applications/app1/devices", {
    end_device: {
      ids,
      name: `Probe ${id}`,
      description: "<b>x</b>",
      attributes: { site: "north" },
      version_ids: { brand_id: "acme", model_id: "probe" },
      locations: { user: { latitude: 52.1, longitude: 4.9, source: "SOURCE_REGISTRY" } },
      network_server_address: "localhost",
      application_server_address: "localhost",
      join_server_address: "localhost",
    },
  });
  if (identityOnly) return;

  const activated = address !== undefined;
  const radio = {
    lorawan_version: "MAC_V1_0_3",
    lorawan_phy_version: "PHY_V1_0_3_REV_A",
    frequency_plan_id: PLAN,
    supports_join: !activated,
  };
  const session = (keys: object) => (activated ? { session: { dev_addr: address, keys } } : {});
  await put(
    "ns",
    {
      ...radio,
      ...session({ f_nwk_s_int_key: { key: NETWORK_KEY } }),
      ...(activated ? { mac_settings: { resets_f_cnt: true } } : {}),
    },
    [
      ...Object.keys(radio),
      ...(activated ? ["session.dev_addr", "session.keys.f_nwk_s_int_key.key", "mac_settings.resets_f_cnt"] : []),
    ],
  );
  await put(
    "as",
    {
      formatters: { up_formatter: "FORMATTER_JAVASCRIPT", up_formatter_parameter: FORMATTER },
      ...session({ app_s_key: { key: PAYLOAD_KEY } }),
    },
    ["formatters", ...(activated ? ["session.dev_addr", "session.keys.app_s_key.key"] : [])],
  );
  if (activated) return;
  const join = {
    network_server_address: "localhost",
    application_server_address: "localhost",
    root_keys: { app_key: { key: APP_KEY } },
  };
  await put("js", join, ["network_server_address", "application_server_address", "root_keys.app_key.key"]);
}

async function connect(eui: string, stack: Stack): Promise<GatewaySimulator> {
  const gateway = new GatewaySimulator(eui, stack.udpPort);
  await gateway.pull();
  // The server learns where the gateway is from its first packet before it takes an uplink from it.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await gateway.pull();
  await gateway.status();
  return gateway;
}

/** A gateway that was heard and is gone: its status, one frame of no device here, and the server's note of its end. */
async function comeAndGo(stack: Stack, api: Call): Promise<void> {
  const gateway = await connect(GONE_EUI, stack);
  const keys = { nwkSKey: Buffer.from(NETWORK_KEY, "hex"), appSKey: Buffer.from(PAYLOAD_KEY, "hex") };
  await gateway.uplink(dataUp({ devAddr: "01000009", ...keys, fCnt: 1 }, 2, Buffer.from([1])));
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  gateway.close();
  for (const end = Date.now() + 60_000; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- the server is asked again until it has noticed.
    if ((await api("GET", "/gs/gateways/gw-gone/connection/stats")).disconnected_at !== undefined) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("the server did not notice that the gateway is gone");
}

/**
 * A join, four uplinks with an answered status request, and one uplink of a second device. The gateway stays connected
 * for the checks.
 */
async function sendTraffic(stack: Stack): Promise<DeviceSession> {
  const gateway = await connect(GATEWAY_EUI, stack);
  try {
    await gateway.uplink(joinRequest(APP_KEY, JOIN_EUI, "70B3D57ED0000001", 1));
    const accept = await gateway.downlink(15_000);
    if (accept === undefined) throw new Error("the server did not accept the join");
    const joined = readJoinAccept(APP_KEY, accept, 1);
    let answered = false;
    for (let count = 0; count < 4; count += 1) {
      // oxlint-disable-next-line no-await-in-loop -- a device sends one frame after another.
      await gateway.uplink(dataUp(joined, 7, Buffer.from([20 + count, 0xff])));
      // oxlint-disable-next-line no-await-in-loop -- the server's answer comes before the next frame.
      const down = await gateway.downlink(4_000);
      if (down === undefined || answered || !downFOpts(down).includes(0x06)) continue;
      answered = true;
      const status = { fOpts: Buffer.from([0x06, 200, 9]) };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await gateway.uplink(dataUp(joined, null, Buffer.alloc(0), status));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await gateway.downlink(2_500);
    }
    const keys = { nwkSKey: Buffer.from(NETWORK_KEY, "hex"), appSKey: Buffer.from(PAYLOAD_KEY, "hex") };
    await gateway.uplink(
      dataUp({ devAddr: "01000002", ...keys, fCnt: 1 }, 2, Buffer.from([1, 2, 3])),
      "SF9BW125",
      868.3,
    );
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    gateway.stayConnected();
    return joined;
  } catch (error) {
    gateway.close();
    throw error;
  }
}

export async function seed(stack: Stack): Promise<Seeded> {
  const api = apiOf(stack);
  const secret = (text: string) => ({ value: Buffer.from(text).toString("base64") });
  await api("POST", "/users/admin/organizations", { organization: { ids: { organization_id: "acme" }, name: "Acme" } });
  const application = { ids: { application_id: "app1" }, name: "Field sensors", description: "Soil probes" };
  await api("POST", "/organizations/acme/applications", { application });
  await api("POST", "/users/admin/applications", { application: { ids: { application_id: "app2" }, name: "Second" } });
  const placed = { frequency_plan_ids: [PLAN], gateway_server_address: "localhost" };
  const position = { latitude: 52.37, longitude: 4.88, altitude: 12, source: "SOURCE_REGISTRY" };
  await api("POST", "/organizations/acme/gateways", {
    gateway: {
      ids: { gateway_id: "gw1", eui: GATEWAY_EUI },
      name: "Roof",
      ...placed,
      antennas: [{ gain: 2.15, location: position }],
      attributes: { site: "roof" },
      lbs_lns_secret: secret("SECRET-LNS"),
      target_cups_key: secret("SECRET-CUPS"),
      claim_authentication_code: { secret: secret("SECRET-CAC") },
    },
  });
  await api("POST", "/organizations/acme/gateways", {
    gateway: { ids: { gateway_id: "gw-never", eui: "00800000A0001235" }, name: "Spare", ...placed },
  });
  await api("POST", "/organizations/acme/gateways", {
    gateway: { ids: { gateway_id: "gw-gone", eui: GONE_EUI }, name: "Mast", ...placed },
  });

  await api("POST", "/users", {
    user: {
      ids: { user_id: "reader" },
      primary_email_address: "reader@example.com",
      // Nobody signs in with it; the letters and the digit are what the server asks of one.
      password: `Aa1-${randomUUID()}`,
      state: "STATE_APPROVED",
    },
  });
  await api("PUT", "/organizations/acme/collaborators", {
    collaborator: {
      ids: { user_ids: { user_id: "reader" } },
      rights: ["RIGHT_ORGANIZATION_ALL", "RIGHT_APPLICATION_ALL", "RIGHT_GATEWAY_ALL"],
    },
  });
  const makeKey = async (scope: string, rights: readonly string[], as?: string): Promise<string> =>
    String((await api("POST", `${scope}/api-keys`, { name: "studio", rights }, as)).key);
  const wide = [...USER_RIGHTS, ...ORGANIZATION_RIGHTS, ...APPLICATION_RIGHTS, ...GATEWAY_RIGHTS];
  const keys = {
    application: await makeKey("/applications/app1", APPLICATION_RIGHTS),
    applicationInfo: await makeKey("/applications/app1", ["RIGHT_APPLICATION_INFO"]),
    gateway: await makeKey("/gateways/gw1", GATEWAY_RIGHTS),
    organization: await makeKey("/organizations/acme", [
      ...ORGANIZATION_RIGHTS,
      ...APPLICATION_RIGHTS,
      ...GATEWAY_RIGHTS,
    ]),
    user: await makeKey("/users/reader", wide, makeUserKey("reader")),
    administrator: await makeKey("/users/admin", wide),
    everything: stack.bootstrapKey,
  };

  await addDevice(api, { id: "otaa-1", eui: "70B3D57ED0000001" });
  for (const digit of [2, 3, 4, 5]) {
    // oxlint-disable-next-line no-await-in-loop -- one device after another, so their creation times are in order.
    await addDevice(api, { id: `abp-${digit}`, eui: `70B3D57ED000000${digit}`, address: `0100000${digit}` });
  }
  await addDevice(api, { id: "is-only", eui: "70B3D57ED0000006", identityOnly: true });
  const plain = (at: number) =>
    api("POST", "/applications/app2/devices", {
      end_device: { ids: { device_id: `many-${at}`, application_ids: { application_id: "app2" } } },
    });
  for (let at = 0; at < MANY_DEVICES; at += 10) {
    // oxlint-disable-next-line no-await-in-loop -- ten at a time, so the server is not flooded.
    await Promise.all(Array.from({ length: 10 }, (_value, offset) => plain(at + offset)));
  }

  await comeAndGo(stack, api);
  const joined = await sendTraffic(stack);
  const hex = (key: Buffer) => key.toString("hex").toUpperCase();
  const plainSecrets = ["SECRET-LNS", "SECRET-CUPS", "SECRET-CAC"];
  return {
    keys,
    secrets: [
      APP_KEY,
      NETWORK_KEY,
      PAYLOAD_KEY,
      hex(joined.nwkSKey),
      hex(joined.appSKey),
      ...plainSecrets,
      ...plainSecrets.map((text) => secret(text).value),
      ...Object.values(keys),
    ],
  };
}
