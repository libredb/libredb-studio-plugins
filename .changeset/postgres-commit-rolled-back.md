---
"@libredb/provider-postgres": patch
---

Pressing COMMIT after a failed statement now reports an error, because PostgreSQL rolls such a transaction back.
Until now it said that the transaction was committed.
