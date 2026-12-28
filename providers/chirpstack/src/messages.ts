/**
 * The messages of the methods this package calls, as `@grpc/proto-loader` reads them (field names as the protos spell
 * them, 64-bit numbers and enum values as text, every field present) and as the client answers them, key members gone.
 * Only the members the package reads are named; a source document shows a message whole.
 */

/** A protobuf timestamp: seconds as text, since they are 64 bits wide. */
export interface Timestamp {
  readonly seconds: string;
  readonly nanos: number;
}

type Time = Timestamp | null;

export interface TenantItem {
  readonly id: string;
  readonly name: string;
  readonly can_have_gateways: boolean;
  readonly max_gateway_count: number;
  readonly max_device_count: number;
  readonly created_at: Time;
  readonly updated_at: Time;
}

export interface ApplicationItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly created_at: Time;
  readonly updated_at: Time;
}

export interface GatewayItem {
  readonly gateway_id: string;
  readonly name: string;
  readonly description: string;
  readonly state: string;
  readonly last_seen_at: Time;
  readonly location: {
    readonly latitude: number;
    readonly longitude: number;
    readonly altitude: number;
    readonly source: string;
  } | null;
  readonly tenant_id: string;
}

export interface DeviceProfileItem {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly mac_version: string;
  readonly reg_params_revision: string;
  readonly supports_otaa: boolean;
  readonly supports_class_b: boolean;
  readonly supports_class_c: boolean;
  readonly created_at: Time;
}

export interface DeviceItem {
  readonly dev_eui: string;
  readonly name: string;
  readonly description: string;
  readonly device_profile_id: string;
  readonly device_profile_name: string;
  readonly last_seen_at: Time;
  readonly device_status: {
    readonly battery_level: number;
    readonly margin: number;
    readonly external_power_source: boolean;
  } | null;
}

export interface MulticastGroupItem {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly group_type: string;
}

export interface QueueItem {
  readonly id: string;
  readonly is_pending: boolean;
  readonly confirmed: boolean;
  readonly f_port: number;
  readonly f_cnt_down: number;
  readonly is_encrypted: boolean;
  readonly expires_at: Time;
  readonly data: Buffer;
}

interface Page<Item> {
  readonly total_count: number;
  readonly result: readonly Item[];
}

export interface Metric {
  readonly name: string;
  readonly kind: string;
  readonly timestamps: readonly Timestamp[];
  readonly datasets: readonly { readonly label: string; readonly data: readonly number[] }[];
}

/** One entry of a stream, its body parsed from the JSON text ChirpStack writes. */
export interface StreamEntry {
  readonly id: string;
  readonly time: Time;
  readonly description: string;
  readonly properties: Readonly<Record<string, string>>;
  /** Null where `unreadable`: the text was no JSON. */
  readonly body: unknown;
  readonly unreadable: boolean;
}

/** What each unary method answers. */
export interface UnaryAnswers {
  "TenantService.Get": { readonly tenant: { readonly id: string; readonly name: string } | null };
  "TenantService.List": Page<TenantItem>;
  "ApplicationService.List": Page<ApplicationItem>;
  "DeviceProfileService.Get": {
    readonly device_profile: { readonly payload_codec_script: string } | null;
  };
  "DeviceProfileService.List": Page<DeviceProfileItem>;
  "DeviceService.Get": { readonly device: { readonly variables: readonly string[] } | null };
  "DeviceService.List": Page<DeviceItem>;
  "DeviceService.GetMetrics": {
    readonly metrics: Readonly<Record<string, Metric>>;
    readonly states: Readonly<Record<string, { readonly name: string; readonly value: string }>>;
  };
  "DeviceService.GetLinkMetrics": Readonly<Record<string, Metric | null>>;
  "DeviceService.GetQueue": Page<QueueItem>;
  "GatewayService.Get": { readonly gateway: { readonly gateway_id: string } | null };
  "GatewayService.List": Page<GatewayItem>;
  "GatewayService.GetMetrics": Readonly<Record<string, Metric | null>>;
  "MulticastGroupService.List": Page<MulticastGroupItem>;
  "InternalService.GetDevicesSummary": {
    readonly active_count: number;
    readonly inactive_count: number;
    readonly never_seen_count: number;
  };
  "InternalService.GetGatewaysSummary": {
    readonly online_count: number;
    readonly offline_count: number;
    readonly never_seen_count: number;
  };
}

export type UnaryMethod = keyof UnaryAnswers;
export type StreamMethod =
  "InternalService.StreamDeviceEvents" | "InternalService.StreamDeviceFrames" | "InternalService.StreamGatewayFrames";
