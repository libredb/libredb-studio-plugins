---
"@libredb/provider-redis": patch
---

FalkorDB 6.4.2, Redict 7.3.6 and Kvrocks 2.17.0 are listed as measured products, each with its notes.
The object tree opens on Kvrocks: where the server has no setting `databases`, its own `redis-databases` gives the number of databases.
Container discovery finds a FalkorDB, with the password of `VALKEY_ARGS` or `REDIS_ARGS`, and a Redict.
