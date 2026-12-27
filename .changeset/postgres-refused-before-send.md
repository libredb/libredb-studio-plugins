---
"@libredb/provider-postgres": patch
---

A statement, a transaction or a maintenance run on a connection that names no database is answered as `refused-before-send` with the outcome `not-sent`.
Studio answers it with the code `QUERY_ERROR`, where it answered `CONFIG_ERROR` and said nothing about whether the statement was sent.
The sentence is the same.
