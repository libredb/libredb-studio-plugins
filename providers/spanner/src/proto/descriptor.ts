// GENERATED FILE - do not edit. Run: node scripts/generate-spanner-descriptor.mjs
//
// Source: the protos of googleapis/googleapis vendored in this directory (README.md), cut to the calls and fields the
// package uses by scripts/generate-spanner-descriptor.mjs, run from the package's directory.
// tests/unit/descriptor.test.ts fails on drift.

import type { fromJSON } from "@grpc/proto-loader";

// Asserted, not annotated: protobufjs 7.6.6's typings omit fields its own toJSON writes (see the generator).
// Kept out of bun fmt: generated; the literal is JSON.stringify output, so a proto upgrade diffs line by line.
// prettier-ignore
export const SPANNER_DESCRIPTOR = {
  "nested": {
    "google": {
      "nested": {
        "protobuf": {
          "nested": {
            "Empty": {
              "fields": {}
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
            },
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
            }
          }
        },
        "spanner": {
          "nested": {
            "v1": {
              "nested": {
                "Spanner": {
                  "methods": {
                    "CreateSession": {
                      "requestType": "CreateSessionRequest",
                      "responseType": "Session"
                    },
                    "DeleteSession": {
                      "requestType": "DeleteSessionRequest",
                      "responseType": "google.protobuf.Empty"
                    },
                    "ExecuteStreamingSql": {
                      "requestType": "ExecuteSqlRequest",
                      "responseType": "PartialResultSet",
                      "responseStream": true
                    },
                    "BeginTransaction": {
                      "requestType": "BeginTransactionRequest",
                      "responseType": "Transaction"
                    },
                    "Commit": {
                      "requestType": "CommitRequest",
                      "responseType": "CommitResponse"
                    },
                    "Rollback": {
                      "requestType": "RollbackRequest",
                      "responseType": "google.protobuf.Empty"
                    }
                  }
                },
                "CreateSessionRequest": {
                  "fields": {
                    "database": {
                      "type": "string",
                      "id": 1
                    },
                    "session": {
                      "type": "Session",
                      "id": 2
                    }
                  }
                },
                "Session": {
                  "fields": {
                    "name": {
                      "type": "string",
                      "id": 1
                    },
                    "creator_role": {
                      "type": "string",
                      "id": 5
                    }
                  }
                },
                "DeleteSessionRequest": {
                  "fields": {
                    "name": {
                      "type": "string",
                      "id": 1
                    }
                  }
                },
                "ExecuteSqlRequest": {
                  "fields": {
                    "session": {
                      "type": "string",
                      "id": 1
                    },
                    "transaction": {
                      "type": "TransactionSelector",
                      "id": 2
                    },
                    "sql": {
                      "type": "string",
                      "id": 3
                    },
                    "params": {
                      "type": "google.protobuf.Struct",
                      "id": 4
                    },
                    "param_types": {
                      "keyType": "string",
                      "type": "Type",
                      "id": 5
                    },
                    "seqno": {
                      "type": "int64",
                      "id": 9
                    },
                    "last_statement": {
                      "type": "bool",
                      "id": 17
                    }
                  }
                },
                "BeginTransactionRequest": {
                  "fields": {
                    "session": {
                      "type": "string",
                      "id": 1
                    },
                    "options": {
                      "type": "TransactionOptions",
                      "id": 2
                    }
                  }
                },
                "CommitRequest": {
                  "oneofs": {
                    "transaction": {
                      "oneof": [
                        "transaction_id"
                      ]
                    }
                  },
                  "fields": {
                    "session": {
                      "type": "string",
                      "id": 1
                    },
                    "transaction_id": {
                      "type": "bytes",
                      "id": 2
                    }
                  }
                },
                "RollbackRequest": {
                  "fields": {
                    "session": {
                      "type": "string",
                      "id": 1
                    },
                    "transaction_id": {
                      "type": "bytes",
                      "id": 2
                    }
                  }
                },
                "TransactionOptions": {
                  "oneofs": {
                    "mode": {
                      "oneof": [
                        "read_write",
                        "read_only"
                      ]
                    }
                  },
                  "fields": {
                    "read_write": {
                      "type": "ReadWrite",
                      "id": 1
                    },
                    "read_only": {
                      "type": "ReadOnly",
                      "id": 2
                    }
                  },
                  "nested": {
                    "ReadWrite": {
                      "fields": {}
                    },
                    "ReadOnly": {
                      "oneofs": {
                        "timestamp_bound": {
                          "oneof": [
                            "strong"
                          ]
                        }
                      },
                      "fields": {
                        "strong": {
                          "type": "bool",
                          "id": 1
                        }
                      }
                    }
                  }
                },
                "Transaction": {
                  "fields": {
                    "id": {
                      "type": "bytes",
                      "id": 1
                    }
                  }
                },
                "TransactionSelector": {
                  "oneofs": {
                    "selector": {
                      "oneof": [
                        "single_use",
                        "id"
                      ]
                    }
                  },
                  "fields": {
                    "single_use": {
                      "type": "TransactionOptions",
                      "id": 1
                    },
                    "id": {
                      "type": "bytes",
                      "id": 2
                    }
                  }
                },
                "PartialResultSet": {
                  "fields": {
                    "metadata": {
                      "type": "ResultSetMetadata",
                      "id": 1
                    },
                    "values": {
                      "rule": "repeated",
                      "type": "google.protobuf.Value",
                      "id": 2
                    },
                    "chunked_value": {
                      "type": "bool",
                      "id": 3
                    },
                    "stats": {
                      "type": "ResultSetStats",
                      "id": 5
                    }
                  }
                },
                "ResultSetMetadata": {
                  "fields": {
                    "row_type": {
                      "type": "StructType",
                      "id": 1
                    }
                  }
                },
                "ResultSetStats": {
                  "oneofs": {
                    "row_count": {
                      "oneof": [
                        "row_count_exact"
                      ]
                    }
                  },
                  "fields": {
                    "row_count_exact": {
                      "type": "int64",
                      "id": 3
                    }
                  }
                },
                "Type": {
                  "fields": {
                    "code": {
                      "type": "TypeCode",
                      "id": 1
                    },
                    "array_element_type": {
                      "type": "Type",
                      "id": 2
                    },
                    "struct_type": {
                      "type": "StructType",
                      "id": 3
                    },
                    "type_annotation": {
                      "type": "TypeAnnotationCode",
                      "id": 4
                    },
                    "proto_type_fqn": {
                      "type": "string",
                      "id": 5
                    }
                  }
                },
                "StructType": {
                  "fields": {
                    "fields": {
                      "rule": "repeated",
                      "type": "Field",
                      "id": 1
                    }
                  },
                  "nested": {
                    "Field": {
                      "fields": {
                        "name": {
                          "type": "string",
                          "id": 1
                        },
                        "type": {
                          "type": "Type",
                          "id": 2
                        }
                      }
                    }
                  }
                },
                "TypeCode": {
                  "values": {
                    "TYPE_CODE_UNSPECIFIED": 0,
                    "BOOL": 1,
                    "INT64": 2,
                    "FLOAT64": 3,
                    "FLOAT32": 15,
                    "TIMESTAMP": 4,
                    "DATE": 5,
                    "STRING": 6,
                    "BYTES": 7,
                    "ARRAY": 8,
                    "STRUCT": 9,
                    "NUMERIC": 10,
                    "JSON": 11,
                    "PROTO": 13,
                    "ENUM": 14,
                    "INTERVAL": 16,
                    "UUID": 17
                  }
                },
                "TypeAnnotationCode": {
                  "values": {
                    "TYPE_ANNOTATION_CODE_UNSPECIFIED": 0,
                    "PG_NUMERIC": 2,
                    "PG_JSONB": 3,
                    "PG_OID": 4
                  }
                },
                "CommitResponse": {
                  "fields": {
                    "commit_timestamp": {
                      "type": "google.protobuf.Timestamp",
                      "id": 1
                    }
                  }
                }
              }
            },
            "admin": {
              "nested": {
                "database": {
                  "nested": {
                    "v1": {
                      "nested": {
                        "DatabaseAdmin": {
                          "methods": {
                            "UpdateDatabaseDdl": {
                              "requestType": "UpdateDatabaseDdlRequest",
                              "responseType": "google.longrunning.Operation"
                            },
                            "GetDatabaseDdl": {
                              "requestType": "GetDatabaseDdlRequest",
                              "responseType": "GetDatabaseDdlResponse"
                            }
                          }
                        },
                        "UpdateDatabaseDdlRequest": {
                          "fields": {
                            "database": {
                              "type": "string",
                              "id": 1
                            },
                            "statements": {
                              "rule": "repeated",
                              "type": "string",
                              "id": 2
                            },
                            "operation_id": {
                              "type": "string",
                              "id": 3
                            }
                          }
                        },
                        "GetDatabaseDdlRequest": {
                          "fields": {
                            "database": {
                              "type": "string",
                              "id": 1
                            }
                          }
                        },
                        "GetDatabaseDdlResponse": {
                          "fields": {
                            "statements": {
                              "rule": "repeated",
                              "type": "string",
                              "id": 1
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
        },
        "longrunning": {
          "nested": {
            "Operations": {
              "methods": {
                "GetOperation": {
                  "requestType": "GetOperationRequest",
                  "responseType": "Operation"
                },
                "CancelOperation": {
                  "requestType": "CancelOperationRequest",
                  "responseType": "google.protobuf.Empty"
                }
              }
            },
            "Operation": {
              "oneofs": {
                "result": {
                  "oneof": [
                    "error"
                  ]
                }
              },
              "fields": {
                "name": {
                  "type": "string",
                  "id": 1
                },
                "done": {
                  "type": "bool",
                  "id": 3
                },
                "error": {
                  "type": "google.rpc.Status",
                  "id": 4
                }
              }
            },
            "GetOperationRequest": {
              "fields": {
                "name": {
                  "type": "string",
                  "id": 1
                }
              }
            },
            "CancelOperationRequest": {
              "fields": {
                "name": {
                  "type": "string",
                  "id": 1
                }
              }
            }
          }
        },
        "rpc": {
          "nested": {
            "Status": {
              "fields": {
                "code": {
                  "type": "int32",
                  "id": 1
                },
                "message": {
                  "type": "string",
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
