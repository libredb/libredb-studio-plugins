---
"@libredb/provider-mssql": patch
---

The package now bundles mssql 12.8.4, with tedious 20.3.0 as before.
A refused login that tedious reports as several errors at once now carries the first error's code and message.
