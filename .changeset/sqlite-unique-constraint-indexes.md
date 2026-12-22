---
"@libredb/provider-sqlite": patch
---

A table's detail lists the index SQLite builds for a `UNIQUE` or a non-rowid `PRIMARY KEY` constraint, `sqlite_autoindex_<table>_<n>`, with its columns and as unique, so a column made unique by a constraint reads as unique, as one under a `CREATE UNIQUE INDEX` already did.
The Indexes folder and its count still list only the indexes a user created.
