---
"@libredb/provider-sdk": minor
---

Add the optional `migrationDdl.dropConstrainedColumn` declined change for engines that refuse to drop a column covered by a source-side constraint directly (refs libredb/libredb-studio#3873).
It accepts the same `{name}` fill as `dropColumn` and defaults to absent (`null` in `ABSENT_READINGS`), so existing manifests stay valid and unchanged engines keep their `dropColumn` behavior.
The manifest schema digest `MANIFEST_SCHEMA_SHA256` changes with this schema addition, so hosts and validators move together.
