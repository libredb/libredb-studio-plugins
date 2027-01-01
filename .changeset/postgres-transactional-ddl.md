---
"@libredb/provider-postgres": patch
---

Withdraw the transactional DDL guarantee on sessions whose server cannot reliably establish it from its `version()` response, without withdrawing ordinary transaction support.
