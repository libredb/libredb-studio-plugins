---
"@libredb/provider-bigquery": patch
"@libredb/provider-clickhouse": patch
"@libredb/provider-couchbase": patch
"@libredb/provider-databend": patch
"@libredb/provider-druid": patch
"@libredb/provider-elasticsearch": patch
"@libredb/provider-firestore": patch
"@libredb/provider-influxdb": patch
"@libredb/provider-kubernetes": patch
"@libredb/provider-libsql": patch
"@libredb/provider-prometheus": patch
"@libredb/provider-qdrant": patch
"@libredb/provider-rabbitmq": patch
"@libredb/provider-s3": patch
"@libredb/provider-snowflake": patch
"@libredb/provider-trino": patch
"@libredb/provider-weaviate": patch
---

After the server refuses a request that carried a body, the next request goes out on a new connection.
It could wait for its time limit on the old one, where the server had left the refused body unread and the connection open.
