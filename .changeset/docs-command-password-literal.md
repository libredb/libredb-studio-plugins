---
"@libredb/provider-sdk": patch
---

Document that the value after a command password flag is first compared with the upper-case keys of engines declaring that flag (so a password shaped like `$NAME` matches its own key, and an empty or oversized value matches nothing), and is read as a `$NAME` or `${NAME}` reference only if none matches, matching Studio's CapRover exporter since libredb/libredb-studio#3947.
No runtime or validator behavior changes.
The manifest schema's description of `engineDiscovery` changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
