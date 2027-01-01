---
"@libredb/provider-prometheus": minor
---

Connect to Thanos, Grafana Mimir and Cortex, measured at 0.42.5, 3.2.8 and 1.22.0, with what differs on each in the manifest's notes.
Two optional connection fields: Path prefix, for an API that stands under a path such as /prometheus, and Tenant, sent as X-Scope-OrgID.
A server without build information or health addresses opens and is judged by one metric name, and an address with no Prometheus API says so and names Path prefix.
A count from an answer the server marked as partial reads as at least, a partial TSDB status is refused, and the refusal of an object not found in such an answer says so.
