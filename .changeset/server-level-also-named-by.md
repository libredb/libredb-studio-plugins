---
"@libredb/provider-sdk": minor
---

An engine whose connection can reach a whole server may name the other connection fields that pick one database, in the optional `connection.serverLevel.alsoNamedBy`: a connection that sets one of them reaches that database alone.
The validator refuses a field the engine does not take, and the server level's own field.
Left out, the level's field and a connection string decide it, as before.
A host that takes this SDK reads the member wherever it decides whether a connection reaches the whole server.
A host whose SDK is older than this one refuses a manifest that states the member.
The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
