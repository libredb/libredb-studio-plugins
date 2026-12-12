---
"@libredb/provider-neo4j": patch
---

The package now bundles neo4j-driver-lite 6.3.2.
Nothing a user of the provider sees changes: the driver's new property encryption is not configured, and every value the provider reads decodes as before.
