---
"@libredb/provider-duckdb": patch
---

A statement refused for a Unicode space DuckDB would read as a space is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the database.
The sentences are the same.
