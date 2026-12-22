---
"@libredb/provider-libsql": patch
---

The monitoring overview counts, and the Tables and Indexes panels list, a table or an index whose name starts with `sqlite` but not with `sqlite_`, such as `sqliteXledger`, as the object tree already did.
The Indexes panel and the index count still leave out the `sqlite_autoindex_*` indexes SQLite builds for constraints.
