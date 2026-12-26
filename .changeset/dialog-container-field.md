---
"@libredb/provider-sdk": minor
---

A manifest may name the connection field a host can fill from the server's own list of databases: the optional `connection.dialog.containerField`.
The validator refuses a field the engine does not take, one that names no database on the server, one a field rule requires, one that is not the field of the engine's server level, one on an engine that opens a local file, and one on an engine with no containers to list.
Left out, the host offers no list, as before.
A host whose SDK is older than this one refuses a manifest that states the member.
The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
