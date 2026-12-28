// GENERATED FILE - do not edit. Run: node scripts/generate-gnmi-descriptor.mjs
//
// Source: openconfig/gnmi's gnmi.proto and gnmi_ext.proto at v0.14.1, vendored in this directory (README.md), cut to
// the calls the package makes by scripts/generate-gnmi-descriptor.mjs, run from the package's directory.
// tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const GNMI_DESCRIPTOR = {
  "nested": {
    "gnmi": {
      "options": {
        "(gnmi_service)": "0.10.0",
        "go_package": "github.com/openconfig/gnmi/proto/gnmi",
        "java_multiple_files": true,
        "java_outer_classname": "GnmiProto",
        "java_package": "com.github.gnmi.proto"
      },
      "nested": {
        "gNMI": {
          "methods": {
            "Capabilities": {
              "requestType": "CapabilityRequest",
              "responseType": "CapabilityResponse"
            },
            "Get": {
              "requestType": "GetRequest",
              "responseType": "GetResponse"
            },
            "Subscribe": {
              "requestType": "SubscribeRequest",
              "requestStream": true,
              "responseType": "SubscribeResponse",
              "responseStream": true
            }
          }
        },
        "Notification": {
          "fields": {
            "timestamp": {
              "type": "int64",
              "id": 1
            },
            "prefix": {
              "type": "Path",
              "id": 2
            },
            "update": {
              "rule": "repeated",
              "type": "Update",
              "id": 4
            },
            "delete": {
              "rule": "repeated",
              "type": "Path",
              "id": 5
            },
            "atomic": {
              "type": "bool",
              "id": 6
            }
          },
          "reserved": [
            "alias",
            [
              3,
              3
            ]
          ]
        },
        "Update": {
          "fields": {
            "path": {
              "type": "Path",
              "id": 1
            },
            "value": {
              "type": "Value",
              "id": 2,
              "options": {
                "deprecated": true
              }
            },
            "val": {
              "type": "TypedValue",
              "id": 3
            },
            "duplicates": {
              "type": "uint32",
              "id": 4
            }
          }
        },
        "TypedValue": {
          "oneofs": {
            "value": {
              "oneof": [
                "string_val",
                "int_val",
                "uint_val",
                "bool_val",
                "bytes_val",
                "float_val",
                "double_val",
                "decimal_val",
                "leaflist_val",
                "any_val",
                "json_val",
                "json_ietf_val",
                "ascii_val",
                "proto_bytes"
              ]
            }
          },
          "fields": {
            "string_val": {
              "type": "string",
              "id": 1
            },
            "int_val": {
              "type": "int64",
              "id": 2
            },
            "uint_val": {
              "type": "uint64",
              "id": 3
            },
            "bool_val": {
              "type": "bool",
              "id": 4
            },
            "bytes_val": {
              "type": "bytes",
              "id": 5
            },
            "float_val": {
              "type": "float",
              "id": 6,
              "options": {
                "deprecated": true
              }
            },
            "double_val": {
              "type": "double",
              "id": 14
            },
            "decimal_val": {
              "type": "Decimal64",
              "id": 7,
              "options": {
                "deprecated": true
              }
            },
            "leaflist_val": {
              "type": "ScalarArray",
              "id": 8
            },
            "any_val": {
              "type": "google.protobuf.Any",
              "id": 9
            },
            "json_val": {
              "type": "bytes",
              "id": 10
            },
            "json_ietf_val": {
              "type": "bytes",
              "id": 11
            },
            "ascii_val": {
              "type": "string",
              "id": 12
            },
            "proto_bytes": {
              "type": "bytes",
              "id": 13
            }
          }
        },
        "Path": {
          "fields": {
            "element": {
              "rule": "repeated",
              "type": "string",
              "id": 1,
              "options": {
                "deprecated": true
              }
            },
            "origin": {
              "type": "string",
              "id": 2
            },
            "elem": {
              "rule": "repeated",
              "type": "PathElem",
              "id": 3
            },
            "target": {
              "type": "string",
              "id": 4
            }
          }
        },
        "PathElem": {
          "fields": {
            "name": {
              "type": "string",
              "id": 1
            },
            "key": {
              "keyType": "string",
              "type": "string",
              "id": 2
            }
          }
        },
        "Value": {
          "options": {
            "deprecated": true
          },
          "fields": {
            "value": {
              "type": "bytes",
              "id": 1
            },
            "type": {
              "type": "Encoding",
              "id": 2
            }
          }
        },
        "Encoding": {
          "values": {
            "JSON": 0,
            "BYTES": 1,
            "PROTO": 2,
            "ASCII": 3,
            "JSON_IETF": 4
          }
        },
        "Error": {
          "options": {
            "deprecated": true
          },
          "fields": {
            "code": {
              "type": "uint32",
              "id": 1
            },
            "message": {
              "type": "string",
              "id": 2
            },
            "data": {
              "type": "google.protobuf.Any",
              "id": 3
            }
          }
        },
        "Decimal64": {
          "options": {
            "deprecated": true
          },
          "fields": {
            "digits": {
              "type": "int64",
              "id": 1
            },
            "precision": {
              "type": "uint32",
              "id": 2
            }
          }
        },
        "ScalarArray": {
          "fields": {
            "element": {
              "rule": "repeated",
              "type": "TypedValue",
              "id": 1
            }
          }
        },
        "SubscribeRequest": {
          "oneofs": {
            "request": {
              "oneof": [
                "subscribe"
              ]
            }
          },
          "fields": {
            "subscribe": {
              "type": "SubscriptionList",
              "id": 1
            },
            "extension": {
              "rule": "repeated",
              "type": "gnmi_ext.Extension",
              "id": 5
            }
          },
          "reserved": [
            [
              4,
              4
            ],
            "aliases"
          ]
        },
        "SubscribeResponse": {
          "oneofs": {
            "response": {
              "oneof": [
                "update",
                "sync_response",
                "error"
              ]
            }
          },
          "fields": {
            "update": {
              "type": "Notification",
              "id": 1
            },
            "sync_response": {
              "type": "bool",
              "id": 3
            },
            "error": {
              "type": "Error",
              "id": 4,
              "options": {
                "deprecated": true
              }
            },
            "extension": {
              "rule": "repeated",
              "type": "gnmi_ext.Extension",
              "id": 5
            }
          }
        },
        "SubscriptionList": {
          "fields": {
            "prefix": {
              "type": "Path",
              "id": 1
            },
            "subscription": {
              "rule": "repeated",
              "type": "Subscription",
              "id": 2
            },
            "qos": {
              "type": "QOSMarking",
              "id": 4
            },
            "mode": {
              "type": "Mode",
              "id": 5
            },
            "allow_aggregation": {
              "type": "bool",
              "id": 6
            },
            "use_models": {
              "rule": "repeated",
              "type": "ModelData",
              "id": 7
            },
            "encoding": {
              "type": "Encoding",
              "id": 8
            },
            "updates_only": {
              "type": "bool",
              "id": 9
            }
          },
          "reserved": [
            [
              3,
              3
            ],
            "use_aliases"
          ],
          "nested": {
            "Mode": {
              "values": {
                "STREAM": 0,
                "ONCE": 1
              }
            }
          }
        },
        "Subscription": {
          "fields": {
            "path": {
              "type": "Path",
              "id": 1
            },
            "mode": {
              "type": "SubscriptionMode",
              "id": 2
            },
            "sample_interval": {
              "type": "uint64",
              "id": 3
            },
            "suppress_redundant": {
              "type": "bool",
              "id": 4
            },
            "heartbeat_interval": {
              "type": "uint64",
              "id": 5
            }
          }
        },
        "SubscriptionMode": {
          "values": {
            "TARGET_DEFINED": 0,
            "ON_CHANGE": 1,
            "SAMPLE": 2
          }
        },
        "QOSMarking": {
          "fields": {
            "marking": {
              "type": "uint32",
              "id": 1
            }
          }
        },
        "GetRequest": {
          "fields": {
            "prefix": {
              "type": "Path",
              "id": 1
            },
            "path": {
              "rule": "repeated",
              "type": "Path",
              "id": 2
            },
            "type": {
              "type": "DataType",
              "id": 3
            },
            "encoding": {
              "type": "Encoding",
              "id": 5
            },
            "use_models": {
              "rule": "repeated",
              "type": "ModelData",
              "id": 6
            },
            "extension": {
              "rule": "repeated",
              "type": "gnmi_ext.Extension",
              "id": 7
            }
          },
          "nested": {
            "DataType": {
              "values": {
                "ALL": 0,
                "CONFIG": 1,
                "STATE": 2,
                "OPERATIONAL": 3
              }
            }
          }
        },
        "GetResponse": {
          "fields": {
            "notification": {
              "rule": "repeated",
              "type": "Notification",
              "id": 1
            },
            "error": {
              "type": "Error",
              "id": 2,
              "options": {
                "deprecated": true
              }
            },
            "extension": {
              "rule": "repeated",
              "type": "gnmi_ext.Extension",
              "id": 3
            }
          }
        },
        "CapabilityRequest": {
          "fields": {
            "extension": {
              "rule": "repeated",
              "type": "gnmi_ext.Extension",
              "id": 1
            }
          }
        },
        "CapabilityResponse": {
          "fields": {
            "supported_models": {
              "rule": "repeated",
              "type": "ModelData",
              "id": 1
            },
            "supported_encodings": {
              "rule": "repeated",
              "type": "Encoding",
              "id": 2
            },
            "gNMI_version": {
              "type": "string",
              "id": 3
            },
            "extension": {
              "rule": "repeated",
              "type": "gnmi_ext.Extension",
              "id": 4
            }
          }
        },
        "ModelData": {
          "fields": {
            "name": {
              "type": "string",
              "id": 1
            },
            "organization": {
              "type": "string",
              "id": 2
            },
            "version": {
              "type": "string",
              "id": 3
            }
          }
        }
      }
    },
    "gnmi_ext": {
      "options": {
        "go_package": "github.com/openconfig/gnmi/proto/gnmi_ext"
      },
      "nested": {
        "Extension": {
          "oneofs": {
            "ext": {
              "oneof": [
                "depth"
              ]
            }
          },
          "fields": {
            "depth": {
              "type": "Depth",
              "id": 5
            }
          }
        },
        "Depth": {
          "fields": {
            "level": {
              "type": "uint32",
              "id": 1
            }
          }
        }
      }
    },
    "google": {
      "nested": {
        "protobuf": {
          "nested": {
            "Any": {
              "fields": {
                "type_url": {
                  "type": "string",
                  "id": 1
                },
                "value": {
                  "type": "bytes",
                  "id": 2
                }
              }
            }
          }
        }
      }
    }
  }
} as Parameters<typeof fromJSON>[0];
