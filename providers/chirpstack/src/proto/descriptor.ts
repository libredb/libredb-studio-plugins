// GENERATED FILE - do not edit. Run: node scripts/generate-chirpstack-descriptor.mjs
//
// Source: ChirpStack's API at v4.20.2, vendored in this directory (README.md), pruned to the methods of src/methods.ts
// and the messages they reach. tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const CHIRPSTACK_DESCRIPTOR = {
  "nested": {
    "api": {
      "options": {
        "csharp_namespace": "Chirpstack.Api",
        "go_package": "github.com/chirpstack/chirpstack/api/go/v4/api",
        "java_multiple_files": true,
        "java_outer_classname": "UserProto",
        "java_package": "io.chirpstack.api",
        "php_metadata_namespace": "GPBMetadata\\Chirpstack\\Api",
        "php_namespace": "Chirpstack\\Api"
      },
      "nested": {
        "TenantService": {
          "methods": {
            "Get": {
              "requestType": "GetTenantRequest",
              "responseType": "GetTenantResponse"
            },
            "List": {
              "requestType": "ListTenantsRequest",
              "responseType": "ListTenantsResponse"
            }
          }
        },
        "Tenant": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "name": {
              "type": "string",
              "id": 2
            },
            "description": {
              "type": "string",
              "id": 3
            },
            "can_have_gateways": {
              "type": "bool",
              "id": 4
            },
            "max_gateway_count": {
              "type": "uint32",
              "id": 5
            },
            "max_device_count": {
              "type": "uint32",
              "id": 6
            },
            "private_gateways_up": {
              "type": "bool",
              "id": 7
            },
            "private_gateways_down": {
              "type": "bool",
              "id": 8
            },
            "tags": {
              "keyType": "string",
              "type": "string",
              "id": 9
            },
            "dev_addr_prefixes": {
              "rule": "repeated",
              "type": "string",
              "id": 10
            }
          }
        },
        "TenantListItem": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "name": {
              "type": "string",
              "id": 4
            },
            "can_have_gateways": {
              "type": "bool",
              "id": 5
            },
            "private_gateways_up": {
              "type": "bool",
              "id": 6
            },
            "private_gateways_down": {
              "type": "bool",
              "id": 9
            },
            "max_gateway_count": {
              "type": "uint32",
              "id": 7
            },
            "max_device_count": {
              "type": "uint32",
              "id": 8
            }
          }
        },
        "GetTenantRequest": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            }
          }
        },
        "GetTenantResponse": {
          "fields": {
            "tenant": {
              "type": "Tenant",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            }
          }
        },
        "ListTenantsRequest": {
          "fields": {
            "limit": {
              "type": "uint32",
              "id": 1
            },
            "offset": {
              "type": "uint32",
              "id": 2
            },
            "search": {
              "type": "string",
              "id": 3
            },
            "user_id": {
              "type": "string",
              "id": 4
            }
          }
        },
        "ListTenantsResponse": {
          "fields": {
            "total_count": {
              "type": "uint32",
              "id": 1
            },
            "result": {
              "rule": "repeated",
              "type": "TenantListItem",
              "id": 2
            }
          }
        },
        "ApplicationService": {
          "methods": {
            "List": {
              "requestType": "ListApplicationsRequest",
              "responseType": "ListApplicationsResponse"
            }
          }
        },
        "ApplicationListItem": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "name": {
              "type": "string",
              "id": 4
            },
            "description": {
              "type": "string",
              "id": 5
            }
          }
        },
        "ListApplicationsRequest": {
          "fields": {
            "limit": {
              "type": "uint32",
              "id": 1
            },
            "offset": {
              "type": "uint32",
              "id": 2
            },
            "search": {
              "type": "string",
              "id": 3
            },
            "tenant_id": {
              "type": "string",
              "id": 4
            }
          }
        },
        "ListApplicationsResponse": {
          "fields": {
            "total_count": {
              "type": "uint32",
              "id": 1
            },
            "result": {
              "rule": "repeated",
              "type": "ApplicationListItem",
              "id": 2
            }
          }
        },
        "CodecRuntime": {
          "values": {
            "NONE": 0,
            "CAYENNE_LPP": 1,
            "JS": 2
          }
        },
        "MeasurementKind": {
          "values": {
            "UNKNOWN": 0,
            "COUNTER": 1,
            "ABSOLUTE": 2,
            "GAUGE": 3,
            "STRING": 4
          }
        },
        "CadPeriodicity": {
          "values": {
            "SEC_1": 0,
            "MS_500": 1,
            "MS_250": 2,
            "MS_100": 3,
            "MS_50": 4,
            "MS_20": 5
          }
        },
        "SecondChAckOffset": {
          "values": {
            "KHZ_0": 0,
            "KHZ_200": 1,
            "KHZ_400": 2,
            "KHZ_800": 3,
            "KHZ_1600": 4,
            "KHZ_3200": 5
          }
        },
        "RelayModeActivation": {
          "values": {
            "DISABLE_RELAY_MODE": 0,
            "ENABLE_RELAY_MODE": 1,
            "DYNAMIC": 2,
            "END_DEVICE_CONTROLLED": 3
          }
        },
        "Ts003Version": {
          "values": {
            "TS003_NOT_IMPLEMENTED": 0,
            "TS003_V100": 1,
            "TS003_v200": 2
          }
        },
        "Ts004Version": {
          "values": {
            "TS004_NOT_IMPLEMENTED": 0,
            "TS004_V100": 1,
            "TS004_V200": 2
          }
        },
        "Ts005Version": {
          "values": {
            "TS005_NOT_IMPLEMENTED": 0,
            "TS005_V100": 1,
            "TS005_V200": 2
          }
        },
        "DeviceProfileService": {
          "methods": {
            "Get": {
              "requestType": "GetDeviceProfileRequest",
              "responseType": "GetDeviceProfileResponse"
            },
            "List": {
              "requestType": "ListDeviceProfilesRequest",
              "responseType": "ListDeviceProfilesResponse"
            }
          }
        },
        "DeviceProfile": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "tenant_id": {
              "type": "string",
              "id": 2
            },
            "name": {
              "type": "string",
              "id": 3
            },
            "description": {
              "type": "string",
              "id": 26
            },
            "region": {
              "type": "common.Region",
              "id": 4
            },
            "mac_version": {
              "type": "common.MacVersion",
              "id": 5
            },
            "reg_params_revision": {
              "type": "common.RegParamsRevision",
              "id": 6
            },
            "adr_algorithm_id": {
              "type": "string",
              "id": 7
            },
            "payload_codec_runtime": {
              "type": "CodecRuntime",
              "id": 8
            },
            "payload_codec_script": {
              "type": "string",
              "id": 9
            },
            "flush_queue_on_activate": {
              "type": "bool",
              "id": 10
            },
            "uplink_interval": {
              "type": "uint32",
              "id": 11
            },
            "device_status_req_interval": {
              "type": "uint32",
              "id": 12
            },
            "supports_otaa": {
              "type": "bool",
              "id": 13
            },
            "supports_class_b": {
              "type": "bool",
              "id": 14
            },
            "supports_class_c": {
              "type": "bool",
              "id": 15
            },
            "class_b_timeout": {
              "type": "uint32",
              "id": 16
            },
            "class_b_ping_slot_periodicity": {
              "type": "uint32",
              "id": 17
            },
            "class_b_ping_slot_dr": {
              "type": "uint32",
              "id": 18
            },
            "class_b_ping_slot_freq": {
              "type": "uint32",
              "id": 19
            },
            "class_c_timeout": {
              "type": "uint32",
              "id": 20
            },
            "abp_rx1_delay": {
              "type": "uint32",
              "id": 21
            },
            "abp_rx1_dr_offset": {
              "type": "uint32",
              "id": 22
            },
            "abp_rx2_dr": {
              "type": "uint32",
              "id": 23
            },
            "abp_rx2_freq": {
              "type": "uint32",
              "id": 24
            },
            "tags": {
              "keyType": "string",
              "type": "string",
              "id": 25
            },
            "measurements": {
              "keyType": "string",
              "type": "Measurement",
              "id": 27
            },
            "auto_detect_measurements": {
              "type": "bool",
              "id": 28
            },
            "region_config_id": {
              "type": "string",
              "id": 29
            },
            "is_relay": {
              "type": "bool",
              "id": 30
            },
            "is_relay_ed": {
              "type": "bool",
              "id": 31
            },
            "relay_ed_relay_only": {
              "type": "bool",
              "id": 32
            },
            "relay_enabled": {
              "type": "bool",
              "id": 33
            },
            "relay_cad_periodicity": {
              "type": "CadPeriodicity",
              "id": 34
            },
            "relay_default_channel_index": {
              "type": "uint32",
              "id": 35
            },
            "relay_second_channel_freq": {
              "type": "uint32",
              "id": 36
            },
            "relay_second_channel_dr": {
              "type": "uint32",
              "id": 37
            },
            "relay_second_channel_ack_offset": {
              "type": "SecondChAckOffset",
              "id": 38
            },
            "relay_ed_activation_mode": {
              "type": "RelayModeActivation",
              "id": 39
            },
            "relay_ed_smart_enable_level": {
              "type": "uint32",
              "id": 40
            },
            "relay_ed_back_off": {
              "type": "uint32",
              "id": 41
            },
            "relay_ed_uplink_limit_bucket_size": {
              "type": "uint32",
              "id": 42
            },
            "relay_ed_uplink_limit_reload_rate": {
              "type": "uint32",
              "id": 43
            },
            "relay_join_req_limit_reload_rate": {
              "type": "uint32",
              "id": 44
            },
            "relay_notify_limit_reload_rate": {
              "type": "uint32",
              "id": 45
            },
            "relay_global_uplink_limit_reload_rate": {
              "type": "uint32",
              "id": 46
            },
            "relay_overall_limit_reload_rate": {
              "type": "uint32",
              "id": 47
            },
            "relay_join_req_limit_bucket_size": {
              "type": "uint32",
              "id": 48
            },
            "relay_notify_limit_bucket_size": {
              "type": "uint32",
              "id": 49
            },
            "relay_global_uplink_limit_bucket_size": {
              "type": "uint32",
              "id": 50
            },
            "relay_overall_limit_bucket_size": {
              "type": "uint32",
              "id": 51
            },
            "allow_roaming": {
              "type": "bool",
              "id": 52
            },
            "rx1_delay": {
              "type": "uint32",
              "id": 53
            },
            "app_layer_params": {
              "type": "AppLayerParams",
              "id": 54
            },
            "device_id": {
              "type": "string",
              "id": 55
            },
            "firmware_version": {
              "type": "string",
              "id": 56
            },
            "supported_uplink_data_rates": {
              "rule": "repeated",
              "type": "uint32",
              "id": 57
            },
            "class_b_downlink_only": {
              "type": "bool",
              "id": 58
            }
          }
        },
        "Measurement": {
          "fields": {
            "name": {
              "type": "string",
              "id": 2
            },
            "kind": {
              "type": "MeasurementKind",
              "id": 3
            }
          }
        },
        "AppLayerParams": {
          "fields": {
            "ts003_version": {
              "type": "Ts003Version",
              "id": 1
            },
            "ts003_f_port": {
              "type": "uint32",
              "id": 2
            },
            "ts004_version": {
              "type": "Ts004Version",
              "id": 3
            },
            "ts004_f_port": {
              "type": "uint32",
              "id": 4
            },
            "ts005_version": {
              "type": "Ts005Version",
              "id": 5
            },
            "ts005_f_port": {
              "type": "uint32",
              "id": 6
            }
          }
        },
        "DeviceProfileListItem": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "name": {
              "type": "string",
              "id": 4
            },
            "region": {
              "type": "common.Region",
              "id": 5
            },
            "mac_version": {
              "type": "common.MacVersion",
              "id": 6
            },
            "reg_params_revision": {
              "type": "common.RegParamsRevision",
              "id": 7
            },
            "supports_otaa": {
              "type": "bool",
              "id": 8
            },
            "supports_class_b": {
              "type": "bool",
              "id": 9
            },
            "supports_class_c": {
              "type": "bool",
              "id": 10
            },
            "vendor_id": {
              "type": "string",
              "id": 11
            },
            "vendor_name": {
              "type": "string",
              "id": 12
            },
            "device_id": {
              "type": "string",
              "id": 13
            },
            "device_name": {
              "type": "string",
              "id": 14
            },
            "firmware_version": {
              "type": "string",
              "id": 15
            }
          }
        },
        "GetDeviceProfileRequest": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            }
          }
        },
        "GetDeviceProfileResponse": {
          "fields": {
            "device_profile": {
              "type": "DeviceProfile",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            }
          }
        },
        "ListDeviceProfilesRequest": {
          "fields": {
            "limit": {
              "type": "uint32",
              "id": 1
            },
            "offset": {
              "type": "uint32",
              "id": 2
            },
            "search": {
              "type": "string",
              "id": 3
            },
            "tenant_id": {
              "type": "string",
              "id": 4
            },
            "device_id": {
              "type": "string",
              "id": 5
            },
            "global_only": {
              "type": "bool",
              "id": 6
            },
            "tenant_only": {
              "type": "bool",
              "id": 7
            }
          }
        },
        "ListDeviceProfilesResponse": {
          "fields": {
            "total_count": {
              "type": "uint32",
              "id": 1
            },
            "result": {
              "rule": "repeated",
              "type": "DeviceProfileListItem",
              "id": 2
            }
          }
        },
        "DeviceService": {
          "methods": {
            "Get": {
              "requestType": "GetDeviceRequest",
              "responseType": "GetDeviceResponse"
            },
            "List": {
              "requestType": "ListDevicesRequest",
              "responseType": "ListDevicesResponse"
            },
            "GetMetrics": {
              "requestType": "GetDeviceMetricsRequest",
              "responseType": "GetDeviceMetricsResponse"
            },
            "GetLinkMetrics": {
              "requestType": "GetDeviceLinkMetricsRequest",
              "responseType": "GetDeviceLinkMetricsResponse"
            },
            "GetQueue": {
              "requestType": "GetDeviceQueueItemsRequest",
              "responseType": "GetDeviceQueueItemsResponse"
            }
          }
        },
        "Device": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            },
            "name": {
              "type": "string",
              "id": 2
            },
            "description": {
              "type": "string",
              "id": 3
            },
            "application_id": {
              "type": "string",
              "id": 4
            },
            "device_profile_id": {
              "type": "string",
              "id": 5
            },
            "skip_fcnt_check": {
              "type": "bool",
              "id": 6
            },
            "is_disabled": {
              "type": "bool",
              "id": 7
            },
            "variables": {
              "keyType": "string",
              "type": "string",
              "id": 8
            },
            "tags": {
              "keyType": "string",
              "type": "string",
              "id": 9
            },
            "join_eui": {
              "type": "string",
              "id": 10
            }
          }
        },
        "DeviceStatus": {
          "fields": {
            "margin": {
              "type": "int32",
              "id": 1
            },
            "external_power_source": {
              "type": "bool",
              "id": 2
            },
            "battery_level": {
              "type": "float",
              "id": 3
            }
          }
        },
        "DeviceListItem": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "last_seen_at": {
              "type": "google.protobuf.Timestamp",
              "id": 4
            },
            "name": {
              "type": "string",
              "id": 5
            },
            "description": {
              "type": "string",
              "id": 6
            },
            "device_profile_id": {
              "type": "string",
              "id": 7
            },
            "device_profile_name": {
              "type": "string",
              "id": 8
            },
            "device_status": {
              "type": "DeviceStatus",
              "id": 9
            },
            "tags": {
              "keyType": "string",
              "type": "string",
              "id": 10
            }
          }
        },
        "GetDeviceRequest": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            }
          }
        },
        "GetDeviceResponse": {
          "fields": {
            "device": {
              "type": "Device",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "last_seen_at": {
              "type": "google.protobuf.Timestamp",
              "id": 4
            },
            "device_status": {
              "type": "DeviceStatus",
              "id": 5
            },
            "class_enabled": {
              "type": "common.DeviceClass",
              "id": 6
            }
          }
        },
        "ListDevicesRequest": {
          "fields": {
            "limit": {
              "type": "uint32",
              "id": 1
            },
            "offset": {
              "type": "uint32",
              "id": 2
            },
            "search": {
              "type": "string",
              "id": 3
            },
            "application_id": {
              "type": "string",
              "id": 4
            },
            "multicast_group_id": {
              "type": "string",
              "id": 5
            },
            "order_by": {
              "type": "OrderBy",
              "id": 6
            },
            "order_by_desc": {
              "type": "bool",
              "id": 7
            },
            "tags": {
              "keyType": "string",
              "type": "string",
              "id": 8
            },
            "device_profile_id": {
              "type": "string",
              "id": 9
            }
          },
          "nested": {
            "OrderBy": {
              "values": {
                "NAME": 0,
                "DEV_EUI": 1,
                "LAST_SEEN_AT": 2,
                "DEVICE_PROFILE_NAME": 3
              }
            }
          }
        },
        "ListDevicesResponse": {
          "fields": {
            "total_count": {
              "type": "uint32",
              "id": 1
            },
            "result": {
              "rule": "repeated",
              "type": "DeviceListItem",
              "id": 2
            }
          }
        },
        "GetDeviceMetricsRequest": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            },
            "start": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "end": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "aggregation": {
              "type": "common.Aggregation",
              "id": 4
            }
          }
        },
        "GetDeviceMetricsResponse": {
          "fields": {
            "metrics": {
              "keyType": "string",
              "type": "common.Metric",
              "id": 1
            },
            "states": {
              "keyType": "string",
              "type": "DeviceState",
              "id": 2
            }
          }
        },
        "DeviceState": {
          "fields": {
            "name": {
              "type": "string",
              "id": 2
            },
            "value": {
              "type": "string",
              "id": 3
            }
          }
        },
        "GetDeviceLinkMetricsRequest": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            },
            "start": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "end": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "aggregation": {
              "type": "common.Aggregation",
              "id": 4
            }
          }
        },
        "GetDeviceLinkMetricsResponse": {
          "fields": {
            "rx_packets": {
              "type": "common.Metric",
              "id": 1
            },
            "gw_rssi": {
              "type": "common.Metric",
              "id": 2
            },
            "gw_snr": {
              "type": "common.Metric",
              "id": 3
            },
            "rx_packets_per_freq": {
              "type": "common.Metric",
              "id": 4
            },
            "rx_packets_per_dr": {
              "type": "common.Metric",
              "id": 5
            },
            "errors": {
              "type": "common.Metric",
              "id": 6
            }
          }
        },
        "DeviceQueueItem": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "dev_eui": {
              "type": "string",
              "id": 2
            },
            "confirmed": {
              "type": "bool",
              "id": 3
            },
            "f_port": {
              "type": "uint32",
              "id": 4
            },
            "data": {
              "type": "bytes",
              "id": 5
            },
            "object": {
              "type": "google.protobuf.Struct",
              "id": 6
            },
            "is_pending": {
              "type": "bool",
              "id": 7
            },
            "f_cnt_down": {
              "type": "uint32",
              "id": 8
            },
            "is_encrypted": {
              "type": "bool",
              "id": 9
            },
            "expires_at": {
              "type": "google.protobuf.Timestamp",
              "id": 10
            }
          }
        },
        "GetDeviceQueueItemsRequest": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            },
            "count_only": {
              "type": "bool",
              "id": 2
            }
          }
        },
        "GetDeviceQueueItemsResponse": {
          "fields": {
            "total_count": {
              "type": "uint32",
              "id": 1
            },
            "result": {
              "rule": "repeated",
              "type": "DeviceQueueItem",
              "id": 2
            }
          }
        },
        "GatewayService": {
          "methods": {
            "Get": {
              "requestType": "GetGatewayRequest",
              "responseType": "GetGatewayResponse"
            },
            "List": {
              "requestType": "ListGatewaysRequest",
              "responseType": "ListGatewaysResponse"
            },
            "GetMetrics": {
              "requestType": "GetGatewayMetricsRequest",
              "responseType": "GetGatewayMetricsResponse"
            }
          }
        },
        "GatewayState": {
          "values": {
            "NEVER_SEEN": 0,
            "ONLINE": 1,
            "OFFLINE": 2
          }
        },
        "Gateway": {
          "fields": {
            "gateway_id": {
              "type": "string",
              "id": 1
            },
            "name": {
              "type": "string",
              "id": 2
            },
            "description": {
              "type": "string",
              "id": 3
            },
            "location": {
              "type": "common.Location",
              "id": 4
            },
            "tenant_id": {
              "type": "string",
              "id": 5
            },
            "tags": {
              "keyType": "string",
              "type": "string",
              "id": 6
            },
            "metadata": {
              "keyType": "string",
              "type": "string",
              "id": 7
            },
            "stats_interval": {
              "type": "uint32",
              "id": 8
            },
            "downlink_priority": {
              "type": "uint32",
              "id": 9
            }
          }
        },
        "GatewayListItem": {
          "fields": {
            "tenant_id": {
              "type": "string",
              "id": 1
            },
            "gateway_id": {
              "type": "string",
              "id": 2
            },
            "name": {
              "type": "string",
              "id": 3
            },
            "description": {
              "type": "string",
              "id": 4
            },
            "location": {
              "type": "common.Location",
              "id": 5
            },
            "properties": {
              "keyType": "string",
              "type": "string",
              "id": 6
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 7
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 8
            },
            "last_seen_at": {
              "type": "google.protobuf.Timestamp",
              "id": 9
            },
            "state": {
              "type": "GatewayState",
              "id": 10
            },
            "downlink_priority": {
              "type": "uint32",
              "id": 11
            }
          }
        },
        "GetGatewayRequest": {
          "fields": {
            "gateway_id": {
              "type": "string",
              "id": 1
            }
          }
        },
        "GetGatewayResponse": {
          "fields": {
            "gateway": {
              "type": "Gateway",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "last_seen_at": {
              "type": "google.protobuf.Timestamp",
              "id": 4
            }
          }
        },
        "ListGatewaysRequest": {
          "fields": {
            "limit": {
              "type": "uint32",
              "id": 1
            },
            "offset": {
              "type": "uint32",
              "id": 2
            },
            "search": {
              "type": "string",
              "id": 3
            },
            "tenant_id": {
              "type": "string",
              "id": 4
            },
            "multicast_group_id": {
              "type": "string",
              "id": 5
            },
            "order_by": {
              "type": "OrderBy",
              "id": 6
            },
            "order_by_desc": {
              "type": "bool",
              "id": 7
            }
          },
          "nested": {
            "OrderBy": {
              "values": {
                "NAME": 0,
                "GATEWAY_ID": 1,
                "LAST_SEEN_AT": 2
              }
            }
          }
        },
        "ListGatewaysResponse": {
          "fields": {
            "total_count": {
              "type": "uint32",
              "id": 1
            },
            "result": {
              "rule": "repeated",
              "type": "GatewayListItem",
              "id": 2
            }
          }
        },
        "GetGatewayMetricsRequest": {
          "fields": {
            "gateway_id": {
              "type": "string",
              "id": 1
            },
            "start": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "end": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "aggregation": {
              "type": "common.Aggregation",
              "id": 4
            }
          }
        },
        "GetGatewayMetricsResponse": {
          "fields": {
            "rx_packets": {
              "type": "common.Metric",
              "id": 1
            },
            "tx_packets": {
              "type": "common.Metric",
              "id": 2
            },
            "tx_packets_per_freq": {
              "type": "common.Metric",
              "id": 3
            },
            "rx_packets_per_freq": {
              "type": "common.Metric",
              "id": 4
            },
            "tx_packets_per_dr": {
              "type": "common.Metric",
              "id": 5
            },
            "rx_packets_per_dr": {
              "type": "common.Metric",
              "id": 6
            },
            "tx_packets_per_status": {
              "type": "common.Metric",
              "id": 7
            }
          }
        },
        "MulticastGroupService": {
          "methods": {
            "List": {
              "requestType": "ListMulticastGroupsRequest",
              "responseType": "ListMulticastGroupsResponse"
            }
          }
        },
        "MulticastGroupType": {
          "values": {
            "CLASS_C": 0,
            "CLASS_B": 1
          }
        },
        "MulticastGroupListItem": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "created_at": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "updated_at": {
              "type": "google.protobuf.Timestamp",
              "id": 3
            },
            "name": {
              "type": "string",
              "id": 4
            },
            "region": {
              "type": "common.Region",
              "id": 5
            },
            "group_type": {
              "type": "MulticastGroupType",
              "id": 6
            },
            "application_id": {
              "type": "string",
              "id": 7
            },
            "application_name": {
              "type": "string",
              "id": 8
            }
          }
        },
        "ListMulticastGroupsRequest": {
          "fields": {
            "limit": {
              "type": "uint32",
              "id": 1
            },
            "offset": {
              "type": "uint32",
              "id": 2
            },
            "search": {
              "type": "string",
              "id": 3
            },
            "application_id": {
              "type": "string",
              "id": 4
            },
            "dev_eui": {
              "type": "string",
              "id": 5
            },
            "tenant_id": {
              "type": "string",
              "id": 6
            }
          }
        },
        "ListMulticastGroupsResponse": {
          "fields": {
            "total_count": {
              "type": "uint32",
              "id": 1
            },
            "result": {
              "rule": "repeated",
              "type": "MulticastGroupListItem",
              "id": 2
            }
          }
        },
        "InternalService": {
          "methods": {
            "GetDevicesSummary": {
              "requestType": "GetDevicesSummaryRequest",
              "responseType": "GetDevicesSummaryResponse"
            },
            "GetGatewaysSummary": {
              "requestType": "GetGatewaysSummaryRequest",
              "responseType": "GetGatewaysSummaryResponse"
            },
            "StreamGatewayFrames": {
              "requestType": "StreamGatewayFramesRequest",
              "responseType": "LogItem",
              "responseStream": true
            },
            "StreamDeviceFrames": {
              "requestType": "StreamDeviceFramesRequest",
              "responseType": "LogItem",
              "responseStream": true
            },
            "StreamDeviceEvents": {
              "requestType": "StreamDeviceEventsRequest",
              "responseType": "LogItem",
              "responseStream": true
            }
          }
        },
        "GetDevicesSummaryRequest": {
          "fields": {
            "tenant_id": {
              "type": "string",
              "id": 1
            }
          }
        },
        "GetDevicesSummaryResponse": {
          "fields": {
            "active_count": {
              "type": "uint32",
              "id": 1
            },
            "inactive_count": {
              "type": "uint32",
              "id": 2
            },
            "dr_count": {
              "keyType": "uint32",
              "type": "uint32",
              "id": 3
            },
            "never_seen_count": {
              "type": "uint32",
              "id": 4
            }
          }
        },
        "GetGatewaysSummaryRequest": {
          "fields": {
            "tenant_id": {
              "type": "string",
              "id": 1
            }
          }
        },
        "GetGatewaysSummaryResponse": {
          "fields": {
            "online_count": {
              "type": "uint32",
              "id": 1
            },
            "offline_count": {
              "type": "uint32",
              "id": 2
            },
            "never_seen_count": {
              "type": "uint32",
              "id": 3
            }
          }
        },
        "LogItem": {
          "fields": {
            "id": {
              "type": "string",
              "id": 1
            },
            "time": {
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "description": {
              "type": "string",
              "id": 3
            },
            "body": {
              "type": "string",
              "id": 4
            },
            "properties": {
              "keyType": "string",
              "type": "string",
              "id": 5
            }
          }
        },
        "StreamGatewayFramesRequest": {
          "fields": {
            "gateway_id": {
              "type": "string",
              "id": 1
            }
          }
        },
        "StreamDeviceFramesRequest": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            }
          }
        },
        "StreamDeviceEventsRequest": {
          "fields": {
            "dev_eui": {
              "type": "string",
              "id": 1
            }
          }
        }
      }
    },
    "common": {
      "options": {
        "go_package": "github.com/chirpstack/chirpstack/api/go/v4/common",
        "java_package": "io.chirpstack.api",
        "java_multiple_files": true,
        "java_outer_classname": "CommonProto",
        "csharp_namespace": "Chirpstack.Common",
        "php_namespace": "Chirpstack\\Common",
        "php_metadata_namespace": "GPBMetadata\\Chirpstack\\Common"
      },
      "nested": {
        "Region": {
          "values": {
            "EU868": 0,
            "US915": 2,
            "CN779": 3,
            "EU433": 4,
            "AU915": 5,
            "CN470": 6,
            "AS923": 7,
            "AS923_2": 12,
            "AS923_3": 13,
            "AS923_4": 14,
            "KR920": 8,
            "IN865": 9,
            "RU864": 10,
            "ISM2400": 11
          }
        },
        "MacVersion": {
          "values": {
            "LORAWAN_1_0_0": 0,
            "LORAWAN_1_0_1": 1,
            "LORAWAN_1_0_2": 2,
            "LORAWAN_1_0_3": 3,
            "LORAWAN_1_0_4": 4,
            "LORAWAN_1_1_0": 5
          }
        },
        "RegParamsRevision": {
          "values": {
            "A": 0,
            "B": 1,
            "RP002_1_0_0": 2,
            "RP002_1_0_1": 3,
            "RP002_1_0_2": 4,
            "RP002_1_0_3": 5,
            "RP002_1_0_4": 6,
            "RP002_1_0_5": 7
          }
        },
        "LocationSource": {
          "values": {
            "UNKNOWN": 0,
            "GPS": 1,
            "CONFIG": 2,
            "GEO_RESOLVER_TDOA": 3,
            "GEO_RESOLVER_RSSI": 4,
            "GEO_RESOLVER_GNSS": 5,
            "GEO_RESOLVER_WIFI": 6
          }
        },
        "Aggregation": {
          "values": {
            "HOUR": 0,
            "DAY": 1,
            "MONTH": 2,
            "MINUTE": 3
          }
        },
        "MetricKind": {
          "values": {
            "COUNTER": 0,
            "ABSOLUTE": 1,
            "GAUGE": 2
          }
        },
        "Location": {
          "fields": {
            "latitude": {
              "type": "double",
              "id": 1
            },
            "longitude": {
              "type": "double",
              "id": 2
            },
            "altitude": {
              "type": "double",
              "id": 3
            },
            "source": {
              "type": "LocationSource",
              "id": 4
            },
            "accuracy": {
              "type": "float",
              "id": 5
            }
          }
        },
        "Metric": {
          "fields": {
            "name": {
              "type": "string",
              "id": 1
            },
            "timestamps": {
              "rule": "repeated",
              "type": "google.protobuf.Timestamp",
              "id": 2
            },
            "datasets": {
              "rule": "repeated",
              "type": "MetricDataset",
              "id": 3
            },
            "kind": {
              "type": "MetricKind",
              "id": 4
            }
          }
        },
        "MetricDataset": {
          "fields": {
            "label": {
              "type": "string",
              "id": 1
            },
            "data": {
              "rule": "repeated",
              "type": "float",
              "id": 2
            }
          }
        },
        "DeviceClass": {
          "values": {
            "CLASS_A": 0,
            "CLASS_B": 1,
            "CLASS_C": 2
          }
        }
      }
    },
    "google": {
      "nested": {
        "protobuf": {
          "nested": {
            "Timestamp": {
              "fields": {
                "seconds": {
                  "type": "int64",
                  "id": 1
                },
                "nanos": {
                  "type": "int32",
                  "id": 2
                }
              }
            },
            "Struct": {
              "fields": {
                "fields": {
                  "keyType": "string",
                  "type": "Value",
                  "id": 1
                }
              }
            },
            "Value": {
              "oneofs": {
                "kind": {
                  "oneof": [
                    "nullValue",
                    "numberValue",
                    "stringValue",
                    "boolValue",
                    "structValue",
                    "listValue"
                  ]
                }
              },
              "fields": {
                "nullValue": {
                  "type": "NullValue",
                  "id": 1
                },
                "numberValue": {
                  "type": "double",
                  "id": 2
                },
                "stringValue": {
                  "type": "string",
                  "id": 3
                },
                "boolValue": {
                  "type": "bool",
                  "id": 4
                },
                "structValue": {
                  "type": "Struct",
                  "id": 5
                },
                "listValue": {
                  "type": "ListValue",
                  "id": 6
                }
              }
            },
            "NullValue": {
              "values": {
                "NULL_VALUE": 0
              }
            },
            "ListValue": {
              "fields": {
                "values": {
                  "rule": "repeated",
                  "type": "Value",
                  "id": 1
                }
              }
            }
          }
        }
      }
    }
  }
} as Parameters<typeof fromJSON>[0];
