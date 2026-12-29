// GENERATED FILE - do not edit. Run: node scripts/generate-surrealdb-descriptor.mjs
//
// Source: surrealdb/surrealdb-protocol's proto files at v0.15.0, vendored in this directory (README.md), cut to the
// calls the package makes by scripts/generate-surrealdb-descriptor.mjs, run from the package's directory.
// tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const SURREALDB_DESCRIPTOR = {
  "nested": {
    "surrealdb": {
      "nested": {
        "protocol": {
          "nested": {
            "rpc": {
              "nested": {
                "v1": {
                  "nested": {
                    "SurrealDBService": {
                      "methods": {
                        "GetCapabilities": {
                          "requestType": "GetCapabilitiesRequest",
                          "responseType": "GetCapabilitiesResponse"
                        },
                        "Query": {
                          "requestType": "QueryRequest",
                          "responseType": "QueryResponse",
                          "responseStream": true
                        }
                      }
                    },
                    "ClientInfo": {
                      "fields": {
                        "name": {
                          "type": "string",
                          "id": 1
                        },
                        "version": {
                          "type": "string",
                          "id": 2
                        },
                        "platform": {
                          "type": "string",
                          "id": 3
                        },
                        "metadata": {
                          "rule": "repeated",
                          "type": "surrealdb.protocol.v1.KeyValue",
                          "id": 4
                        }
                      }
                    },
                    "LiveQueryDelivery": {
                      "values": {
                        "LIVE_QUERY_DELIVERY_UNSPECIFIED": 0,
                        "LIVE_QUERY_DELIVERY_AT_MOST_ONCE": 1,
                        "LIVE_QUERY_DELIVERY_AT_LEAST_ONCE": 2
                      }
                    },
                    "LiveQueryCapabilities": {
                      "fields": {
                        "delivery": {
                          "type": "LiveQueryDelivery",
                          "id": 1
                        },
                        "resumable": {
                          "type": "bool",
                          "id": 2
                        },
                        "multiple_subscribers": {
                          "type": "bool",
                          "id": 3
                        },
                        "retention": {
                          "type": "surrealdb.protocol.v1.Duration",
                          "id": 4
                        }
                      }
                    },
                    "Limits": {
                      "fields": {
                        "max_message_bytes": {
                          "type": "uint64",
                          "id": 1
                        },
                        "max_chunk_bytes": {
                          "type": "uint64",
                          "id": 2
                        },
                        "max_query_duration": {
                          "type": "surrealdb.protocol.v1.Duration",
                          "id": 3
                        },
                        "max_batch_records": {
                          "type": "uint32",
                          "id": 4
                        }
                      }
                    },
                    "ServerCapabilities": {
                      "fields": {
                        "server_version": {
                          "type": "string",
                          "id": 1
                        },
                        "low_api_version": {
                          "type": "SemVer",
                          "id": 2
                        },
                        "high_api_version": {
                          "type": "SemVer",
                          "id": 3
                        },
                        "capabilities": {
                          "rule": "repeated",
                          "type": "string",
                          "id": 4
                        },
                        "denied_methods": {
                          "rule": "repeated",
                          "type": "string",
                          "id": 5
                        },
                        "limits": {
                          "type": "Limits",
                          "id": 6
                        },
                        "live_queries": {
                          "type": "LiveQueryCapabilities",
                          "id": 7
                        },
                        "accepted_message_encodings": {
                          "rule": "repeated",
                          "type": "string",
                          "id": 8
                        }
                      }
                    },
                    "GetCapabilitiesRequest": {
                      "fields": {
                        "context": {
                          "type": "RequestContext",
                          "id": 1
                        },
                        "client": {
                          "type": "ClientInfo",
                          "id": 2
                        }
                      }
                    },
                    "GetCapabilitiesResponse": {
                      "fields": {
                        "capabilities": {
                          "type": "ServerCapabilities",
                          "id": 1
                        }
                      }
                    },
                    "QueryRequest": {
                      "fields": {
                        "context": {
                          "type": "RequestContext",
                          "id": 1
                        },
                        "query": {
                          "type": "string",
                          "id": 2
                        },
                        "variables": {
                          "type": "surrealdb.protocol.v1.Variables",
                          "id": 3
                        },
                        "accepted_encodings": {
                          "rule": "repeated",
                          "type": "ResultEncoding",
                          "id": 4
                        },
                        "max_batch_records": {
                          "type": "uint32",
                          "id": 5
                        }
                      }
                    },
                    "ResultEncoding": {
                      "values": {
                        "RESULT_ENCODING_UNSPECIFIED": 0,
                        "RESULT_ENCODING_VALUES": 1,
                        "RESULT_ENCODING_ARROW": 2
                      }
                    },
                    "QueryStatementKind": {
                      "values": {
                        "QUERY_STATEMENT_KIND_UNSPECIFIED": 0,
                        "QUERY_STATEMENT_KIND_OTHER": 1,
                        "QUERY_STATEMENT_KIND_LIVE": 2,
                        "QUERY_STATEMENT_KIND_KILL": 3
                      }
                    },
                    "QueryResponseKind": {
                      "values": {
                        "QUERY_RESPONSE_KIND_UNSPECIFIED": 0,
                        "QUERY_RESPONSE_KIND_SINGLE": 1,
                        "QUERY_RESPONSE_KIND_BATCHED": 2,
                        "QUERY_RESPONSE_KIND_BATCHED_FINAL": 3
                      }
                    },
                    "ValueBatch": {
                      "fields": {
                        "values": {
                          "rule": "repeated",
                          "type": "surrealdb.protocol.v1.Value",
                          "id": 1
                        }
                      }
                    },
                    "ArrowBatch": {
                      "fields": {
                        "payload": {
                          "type": "bytes",
                          "id": 1
                        },
                        "stream_sequence": {
                          "type": "uint32",
                          "id": 2
                        }
                      }
                    },
                    "QueryStats": {
                      "fields": {
                        "records_returned": {
                          "type": "int64",
                          "id": 1
                        },
                        "bytes_returned": {
                          "type": "int64",
                          "id": 2
                        },
                        "records_scanned": {
                          "type": "int64",
                          "id": 3
                        },
                        "bytes_scanned": {
                          "type": "int64",
                          "id": 4
                        },
                        "execution_duration": {
                          "type": "surrealdb.protocol.v1.Duration",
                          "id": 5
                        }
                      }
                    },
                    "QueryBegin": {
                      "fields": {
                        "query_id": {
                          "type": "surrealdb.protocol.v1.Uuid",
                          "id": 1
                        },
                        "statement_count": {
                          "type": "uint32",
                          "id": 2
                        }
                      }
                    },
                    "QueryBatchFrame": {
                      "oneofs": {
                        "payload": {
                          "oneof": [
                            "values",
                            "arrow"
                          ]
                        }
                      },
                      "fields": {
                        "query_index": {
                          "type": "uint32",
                          "id": 1
                        },
                        "batch_index": {
                          "type": "uint64",
                          "id": 2
                        },
                        "kind": {
                          "type": "QueryResponseKind",
                          "id": 3
                        },
                        "statement_kind": {
                          "type": "QueryStatementKind",
                          "id": 4
                        },
                        "stats": {
                          "type": "QueryStats",
                          "id": 5
                        },
                        "error": {
                          "type": "surrealdb.protocol.v1.SurrealError",
                          "id": 6
                        },
                        "values": {
                          "type": "ValueBatch",
                          "id": 7
                        },
                        "arrow": {
                          "type": "ArrowBatch",
                          "id": 8
                        }
                      }
                    },
                    "QueryEnd": {
                      "fields": {
                        "result_count": {
                          "type": "uint32",
                          "id": 1
                        },
                        "execution_duration": {
                          "type": "surrealdb.protocol.v1.Duration",
                          "id": 2
                        }
                      }
                    },
                    "QueryResponse": {
                      "oneofs": {
                        "frame": {
                          "oneof": [
                            "begin",
                            "batch",
                            "end",
                            "error"
                          ]
                        }
                      },
                      "fields": {
                        "begin": {
                          "type": "QueryBegin",
                          "id": 1
                        },
                        "batch": {
                          "type": "QueryBatchFrame",
                          "id": 2
                        },
                        "end": {
                          "type": "QueryEnd",
                          "id": 3
                        },
                        "error": {
                          "type": "surrealdb.protocol.v1.SurrealError",
                          "id": 4
                        }
                      }
                    },
                    "RequestContext": {
                      "fields": {
                        "session": {
                          "type": "surrealdb.protocol.v1.Uuid",
                          "id": 1
                        },
                        "transaction": {
                          "type": "surrealdb.protocol.v1.Uuid",
                          "id": 2
                        },
                        "timeout": {
                          "type": "surrealdb.protocol.v1.Duration",
                          "id": 3
                        }
                      },
                      "reserved": [
                        [
                          4,
                          15
                        ]
                      ]
                    },
                    "SemVer": {
                      "fields": {
                        "major": {
                          "type": "uint32",
                          "id": 1
                        },
                        "minor": {
                          "type": "uint32",
                          "id": 2
                        },
                        "patch": {
                          "type": "uint32",
                          "id": 3
                        },
                        "pre_release": {
                          "type": "string",
                          "id": 4
                        }
                      }
                    }
                  }
                }
              }
            },
            "v1": {
              "nested": {
                "NullValue": {
                  "fields": {}
                },
                "NoneValue": {
                  "fields": {}
                },
                "Duration": {
                  "fields": {
                    "seconds": {
                      "type": "int64",
                      "id": 1
                    },
                    "nanos": {
                      "type": "uint32",
                      "id": 2
                    }
                  }
                },
                "Datetime": {
                  "fields": {
                    "seconds": {
                      "type": "int64",
                      "id": 1
                    },
                    "nanos": {
                      "type": "uint32",
                      "id": 2
                    }
                  }
                },
                "Decimal": {
                  "fields": {
                    "value": {
                      "type": "string",
                      "id": 1
                    }
                  }
                },
                "PlainDate": {
                  "fields": {
                    "days": {
                      "type": "int32",
                      "id": 1
                    }
                  }
                },
                "PlainTime": {
                  "fields": {
                    "nanos": {
                      "type": "uint64",
                      "id": 1
                    }
                  }
                },
                "Timestamp": {
                  "fields": {
                    "seconds": {
                      "type": "int64",
                      "id": 1
                    },
                    "nanos": {
                      "type": "uint32",
                      "id": 2
                    }
                  }
                },
                "Interval": {
                  "fields": {
                    "months": {
                      "type": "int32",
                      "id": 1
                    },
                    "days": {
                      "type": "int32",
                      "id": 2
                    },
                    "micros": {
                      "type": "int64",
                      "id": 3
                    }
                  }
                },
                "BigDecimal": {
                  "fields": {
                    "value": {
                      "type": "string",
                      "id": 1
                    }
                  }
                },
                "Uuid": {
                  "fields": {
                    "bytes": {
                      "type": "bytes",
                      "id": 1
                    }
                  }
                },
                "Point": {
                  "fields": {
                    "x": {
                      "type": "double",
                      "id": 1
                    },
                    "y": {
                      "type": "double",
                      "id": 2
                    }
                  }
                },
                "Line": {
                  "fields": {
                    "points": {
                      "rule": "repeated",
                      "type": "Point",
                      "id": 1
                    }
                  }
                },
                "Polygon": {
                  "fields": {
                    "exterior": {
                      "type": "Line",
                      "id": 1
                    },
                    "interiors": {
                      "rule": "repeated",
                      "type": "Line",
                      "id": 2
                    }
                  }
                },
                "MultiPoint": {
                  "fields": {
                    "points": {
                      "rule": "repeated",
                      "type": "Point",
                      "id": 1
                    }
                  }
                },
                "MultiLine": {
                  "fields": {
                    "lines": {
                      "rule": "repeated",
                      "type": "Line",
                      "id": 1
                    }
                  }
                },
                "MultiPolygon": {
                  "fields": {
                    "polygons": {
                      "rule": "repeated",
                      "type": "Polygon",
                      "id": 1
                    }
                  }
                },
                "GeometryCollection": {
                  "fields": {
                    "geometries": {
                      "rule": "repeated",
                      "type": "Geometry",
                      "id": 1
                    }
                  }
                },
                "Geometry": {
                  "oneofs": {
                    "geometry": {
                      "oneof": [
                        "point",
                        "line",
                        "polygon",
                        "multi_point",
                        "multi_line",
                        "multi_polygon",
                        "collection"
                      ]
                    }
                  },
                  "fields": {
                    "point": {
                      "type": "Point",
                      "id": 1
                    },
                    "line": {
                      "type": "Line",
                      "id": 2
                    },
                    "polygon": {
                      "type": "Polygon",
                      "id": 3
                    },
                    "multi_point": {
                      "type": "MultiPoint",
                      "id": 4
                    },
                    "multi_line": {
                      "type": "MultiLine",
                      "id": 5
                    },
                    "multi_polygon": {
                      "type": "MultiPolygon",
                      "id": 6
                    },
                    "collection": {
                      "type": "GeometryCollection",
                      "id": 7
                    }
                  }
                },
                "RecordId": {
                  "fields": {
                    "table": {
                      "type": "string",
                      "id": 1
                    },
                    "id": {
                      "type": "RecordIdKey",
                      "id": 2
                    }
                  }
                },
                "File": {
                  "fields": {
                    "bucket": {
                      "type": "string",
                      "id": 1
                    },
                    "key": {
                      "type": "string",
                      "id": 2
                    }
                  }
                },
                "Array": {
                  "fields": {
                    "values": {
                      "rule": "repeated",
                      "type": "Value",
                      "id": 1
                    }
                  }
                },
                "Set": {
                  "fields": {
                    "values": {
                      "rule": "repeated",
                      "type": "Value",
                      "id": 1
                    }
                  }
                },
                "KeyValue": {
                  "fields": {
                    "key": {
                      "type": "string",
                      "id": 1
                    },
                    "value": {
                      "type": "Value",
                      "id": 2
                    }
                  }
                },
                "Object": {
                  "fields": {
                    "items": {
                      "rule": "repeated",
                      "type": "KeyValue",
                      "id": 1
                    }
                  }
                },
                "ValueBound": {
                  "oneofs": {
                    "bound": {
                      "oneof": [
                        "inclusive",
                        "exclusive",
                        "unbounded"
                      ]
                    }
                  },
                  "fields": {
                    "inclusive": {
                      "type": "Value",
                      "id": 1
                    },
                    "exclusive": {
                      "type": "Value",
                      "id": 2
                    },
                    "unbounded": {
                      "type": "NullValue",
                      "id": 3
                    }
                  }
                },
                "Range": {
                  "fields": {
                    "start": {
                      "type": "ValueBound",
                      "id": 1
                    },
                    "end": {
                      "type": "ValueBound",
                      "id": 2
                    }
                  }
                },
                "Value": {
                  "oneofs": {
                    "value": {
                      "oneof": [
                        "none",
                        "null",
                        "bool",
                        "int64",
                        "float64",
                        "decimal",
                        "string",
                        "bytes",
                        "duration",
                        "datetime",
                        "uuid",
                        "geometry",
                        "table",
                        "record_id",
                        "string_record_id",
                        "file",
                        "range",
                        "regex",
                        "object",
                        "array",
                        "set",
                        "i8",
                        "u8",
                        "i16",
                        "u16",
                        "i32",
                        "u32",
                        "u64",
                        "f16",
                        "f32",
                        "date",
                        "time",
                        "timestamp",
                        "interval",
                        "bigdecimal"
                      ]
                    }
                  },
                  "fields": {
                    "none": {
                      "type": "NoneValue",
                      "id": 1
                    },
                    "null": {
                      "type": "NullValue",
                      "id": 2
                    },
                    "bool": {
                      "type": "bool",
                      "id": 3
                    },
                    "int64": {
                      "type": "int64",
                      "id": 4
                    },
                    "float64": {
                      "type": "double",
                      "id": 5
                    },
                    "decimal": {
                      "type": "Decimal",
                      "id": 6
                    },
                    "string": {
                      "type": "string",
                      "id": 7
                    },
                    "bytes": {
                      "type": "bytes",
                      "id": 8
                    },
                    "duration": {
                      "type": "Duration",
                      "id": 9
                    },
                    "datetime": {
                      "type": "Datetime",
                      "id": 10
                    },
                    "uuid": {
                      "type": "Uuid",
                      "id": 11
                    },
                    "geometry": {
                      "type": "Geometry",
                      "id": 12
                    },
                    "table": {
                      "type": "string",
                      "id": 13
                    },
                    "record_id": {
                      "type": "RecordId",
                      "id": 14
                    },
                    "string_record_id": {
                      "type": "string",
                      "id": 15
                    },
                    "file": {
                      "type": "File",
                      "id": 16
                    },
                    "range": {
                      "type": "Range",
                      "id": 17
                    },
                    "regex": {
                      "type": "string",
                      "id": 18
                    },
                    "object": {
                      "type": "Object",
                      "id": 19
                    },
                    "array": {
                      "type": "Array",
                      "id": 20
                    },
                    "set": {
                      "type": "Set",
                      "id": 21
                    },
                    "i8": {
                      "type": "sint32",
                      "id": 23
                    },
                    "u8": {
                      "type": "uint32",
                      "id": 24
                    },
                    "i16": {
                      "type": "sint32",
                      "id": 25
                    },
                    "u16": {
                      "type": "uint32",
                      "id": 26
                    },
                    "i32": {
                      "type": "sint32",
                      "id": 27
                    },
                    "u32": {
                      "type": "uint32",
                      "id": 28
                    },
                    "u64": {
                      "type": "uint64",
                      "id": 29
                    },
                    "f16": {
                      "type": "float",
                      "id": 30
                    },
                    "f32": {
                      "type": "float",
                      "id": 31
                    },
                    "date": {
                      "type": "PlainDate",
                      "id": 32
                    },
                    "time": {
                      "type": "PlainTime",
                      "id": 33
                    },
                    "timestamp": {
                      "type": "Timestamp",
                      "id": 34
                    },
                    "interval": {
                      "type": "Interval",
                      "id": 35
                    },
                    "bigdecimal": {
                      "type": "BigDecimal",
                      "id": 36
                    }
                  },
                  "reserved": [
                    [
                      22,
                      22
                    ]
                  ]
                },
                "RecordIdKeyBound": {
                  "oneofs": {
                    "bound": {
                      "oneof": [
                        "inclusive",
                        "exclusive",
                        "unbounded"
                      ]
                    }
                  },
                  "fields": {
                    "inclusive": {
                      "type": "RecordIdKey",
                      "id": 1
                    },
                    "exclusive": {
                      "type": "RecordIdKey",
                      "id": 2
                    },
                    "unbounded": {
                      "type": "NullValue",
                      "id": 3
                    }
                  }
                },
                "RecordIdKeyRange": {
                  "fields": {
                    "start": {
                      "type": "RecordIdKeyBound",
                      "id": 1
                    },
                    "end": {
                      "type": "RecordIdKeyBound",
                      "id": 2
                    }
                  }
                },
                "RecordIdKey": {
                  "oneofs": {
                    "id": {
                      "oneof": [
                        "int64",
                        "string",
                        "uuid",
                        "array",
                        "range",
                        "object",
                        "float64",
                        "decimal"
                      ]
                    }
                  },
                  "fields": {
                    "int64": {
                      "type": "int64",
                      "id": 1
                    },
                    "string": {
                      "type": "string",
                      "id": 2
                    },
                    "uuid": {
                      "type": "Uuid",
                      "id": 3
                    },
                    "array": {
                      "type": "Array",
                      "id": 4
                    },
                    "range": {
                      "type": "RecordIdKeyRange",
                      "id": 5
                    },
                    "object": {
                      "type": "Object",
                      "id": 6
                    },
                    "float64": {
                      "type": "double",
                      "id": 7
                    },
                    "decimal": {
                      "type": "Decimal",
                      "id": 8
                    }
                  }
                },
                "Variables": {
                  "fields": {
                    "variables": {
                      "rule": "repeated",
                      "type": "KeyValue",
                      "id": 1
                    }
                  }
                },
                "ErrorKind": {
                  "values": {
                    "ERROR_KIND_UNSPECIFIED": 0,
                    "ERROR_KIND_VALIDATION": 1,
                    "ERROR_KIND_CONFIGURATION": 2,
                    "ERROR_KIND_QUERY": 3,
                    "ERROR_KIND_SERIALIZATION": 4,
                    "ERROR_KIND_NOT_ALLOWED": 5,
                    "ERROR_KIND_NOT_FOUND": 6,
                    "ERROR_KIND_ALREADY_EXISTS": 7,
                    "ERROR_KIND_CONNECTION": 8,
                    "ERROR_KIND_THROWN": 9,
                    "ERROR_KIND_INTERNAL": 10,
                    "ERROR_KIND_CONTEXT": 11
                  }
                },
                "ErrorDetails": {
                  "fields": {
                    "kind": {
                      "type": "string",
                      "id": 1
                    },
                    "content": {
                      "type": "Value",
                      "id": 2
                    }
                  }
                },
                "RetryHint": {
                  "fields": {
                    "after": {
                      "type": "Duration",
                      "id": 1
                    }
                  }
                },
                "SurrealError": {
                  "fields": {
                    "kind": {
                      "type": "ErrorKind",
                      "id": 1
                    },
                    "message": {
                      "type": "string",
                      "id": 2
                    },
                    "code": {
                      "type": "int64",
                      "id": 3
                    },
                    "details": {
                      "type": "ErrorDetails",
                      "id": 4
                    },
                    "cause": {
                      "type": "SurrealError",
                      "id": 5
                    },
                    "retry": {
                      "type": "RetryHint",
                      "id": 6
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
} as Parameters<typeof fromJSON>[0];
