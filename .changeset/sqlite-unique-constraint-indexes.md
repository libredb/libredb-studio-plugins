---
"@libredb/provider-sqlite": minor
---

A table's detail lists the index SQLite builds for a `UNIQUE` or a non-rowid `PRIMARY KEY` constraint, `sqlite_autoindex_<table>_<n>`, with its columns and as unique, and states it as its constraint's (`constraint`), so a column made unique by a constraint reads as unique, as one under a `CREATE UNIQUE INDEX` already did.
The Indexes folder and its count still list only the indexes a user created.
A host whose SDK is 0.7.0 or older refuses such a detail as `tree-answer-unreadable`, so a host takes this release with SDK 0.8.0 beside it.
