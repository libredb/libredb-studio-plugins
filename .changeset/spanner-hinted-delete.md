---
"@libredb/provider-spanner": patch
---

In GoogleSQL, Studio asks before a `DELETE`, an `EXPORT DATA` and a `CALL` of `cancel_query` or `compact_all` that stand behind a statement hint, as `@{...} DELETE FROM t WHERE true`, and before an `INSERT OR UPDATE`, with or without the `OR`, which replaces the rows that are there.
The word `DELETE` is looked for anywhere in the code, so a table defined with `ON DELETE CASCADE` and a column written `delete` without backticks ask too.
