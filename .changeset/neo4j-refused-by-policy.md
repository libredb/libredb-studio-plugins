---
"@libredb/provider-neo4j": patch
---

A statement Studio's read policy refuses is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the statement may have run.
A statement refused after the server was asked to `EXPLAIN` it stays a query error, because its text reached the server.
