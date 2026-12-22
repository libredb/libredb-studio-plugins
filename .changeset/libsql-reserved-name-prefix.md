---
"@libredb/provider-libsql": patch
---

The monitoring overview counts a table or an index whose name starts with `sqlite` but not with `sqlite_`, such as `sqliteXledger`, as the object tree already did.
The Tables panel lists such a table, and the Indexes panel lists the indexes on it.
The Indexes panel and the index count still leave out the `sqlite_autoindex_*` indexes SQLite builds for constraints.
