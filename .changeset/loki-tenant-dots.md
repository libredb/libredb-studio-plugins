---
"@libredb/provider-loki": patch
---

The connection dialog itself refuses `.` and `..` as a tenant, as the package did when the connection was opened.
