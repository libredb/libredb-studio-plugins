---
"@libredb/provider-mssql": patch
---

The package now bundles tedious 20.6.0, with mssql 12.8.4 as before.
It holds the driver's fixes of CVE-2026-150442, GHSA-wwm4-gmj2-446j and GHSA-wj7m-ffj3-574h.
A server that offers no encryption is now refused, unless the connection's TLS mode is `disable`.
