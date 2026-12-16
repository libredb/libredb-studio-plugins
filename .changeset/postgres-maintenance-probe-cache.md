---
"@libredb/provider-postgres": patch
---

Cache measured maintenance capabilities in memory across sessions within the Studio process using a 128-entry LRU cache keyed by effective server host, port, database and complete `version()` text.
Through an SSH tunnel the key uses `ctx.tunnelFarEnd`, and when host or port is unset in the connection fields it resolves them from the client without keeping credentials or connection strings in the key.
Subsequent connections to the same server reuse the cached answer (including `MAINTENANCE_UNMEASURED`) without repeating maintenance-probe SQL statements, while failed or incomplete probes returning `undefined` are not cached and retry on the next connection.
