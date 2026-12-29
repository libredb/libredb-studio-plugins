---
"@libredb/provider-mysql": patch
---

An agent's read-only statement is sent only when it begins with a word that reads: `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `DESCRIBE`, `DESC`, `EXPLAIN` or `ANALYZE`, or with a bracket around a query.
An agent's session on SingleStore is refused by name, as one on Dolt or Percona Server is.
