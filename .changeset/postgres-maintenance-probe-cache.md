---
"@libredb/provider-postgres": patch
---

Cache measured maintenance capabilities in memory across sessions within the Studio process using a 128-entry LRU cache keyed by effective server host, port, client database and complete `version()` text.
Through an SSH tunnel the key uses `ctx.tunnelFarEnd`, and directly it reads `client.host` and `client.port` without keeping credentials or connection strings in the key.
Subsequent connections to the same server reuse the cached answer (including `MAINTENANCE_UNMEASURED`) without repeating maintenance-probe SQL statements, while incomplete probes returning `undefined` or encountering unexpected errors (such as query timeouts) are not cached and retry on the next connection.
