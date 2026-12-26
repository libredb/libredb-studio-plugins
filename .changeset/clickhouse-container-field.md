---
"@libredb/provider-clickhouse": minor
---

The connection dialog can fill Database from the server's own list, and says that an empty one is the user's own default database.
The connection string's example is a ClickHouse URL, where it was a MongoDB one.
A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.
