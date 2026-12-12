---
"@libredb/provider-redis": patch
---

The package now bundles ioredis 6.1.1, held to the RESP2 wire protocol it was measured on, with Studio's patch narrowed to the two defects 6.1.1 still has, and without redis-parser and cluster-key-slot.
After a Sentinel failover the session's connection now reconnects to the master the sentinels name, where it used to end and be reopened on the next command, and a dropped connection is retried with ioredis 6's backoff of up to about 5 seconds.
