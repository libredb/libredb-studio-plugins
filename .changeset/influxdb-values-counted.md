---
"@libredb/provider-influxdb": patch
---

An InfluxDB 3 result whose rows hold very many small lists and structs is refused with what to ask for instead: they may hold 1,000,000 of them, and 4,194,304 values in all.
On InfluxDB 3, add a `LIMIT` or select fewer columns.
