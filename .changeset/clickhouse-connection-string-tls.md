---
"@libredb/provider-clickhouse": patch
---

An `http://` connection string is refused where the connection's SSL / TLS settings choose a mode that encrypts: write `https://` or `clickhouse://`, or choose `disable`. Where the settings choose no mode, the scheme decides.
