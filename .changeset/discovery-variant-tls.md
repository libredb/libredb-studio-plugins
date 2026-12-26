---
"@libredb/provider-sdk": minor
---

Add an optional `tls` field of type `TlsMode` to container discovery variants (`engines[].discovery.variants[].tls`), left out where a discovered connection connects without TLS (`disable`), with absent reading `null` in `ABSENT_READINGS`.
The manifest validator refuses a variant TLS mode that the engine's own `connection.tls.modes` does not list as `discovery-tls-mode-unlisted` at `${pointer}/tls`.
Clarify the `engineDiscovery` schema description and `DiscoveredContainer.commandPasswordVariable` so both state that Studio hands the function the matched command password key only where it is one of the engine's declared `envKeys`, for both a literal match and a `$NAME` or `${NAME}` reference.
The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
