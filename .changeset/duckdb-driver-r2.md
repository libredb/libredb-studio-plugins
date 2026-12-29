---
"@libredb/provider-duckdb": patch
---

The package now bundles DuckDB 2.0.1 through @duckdb/node-api 2.0.1-r.2.
A date, or a timestamp in seconds or milliseconds, that is infinity reads `infinity` or `-infinity`; before, it read as a date such as 5881580-07-11.
A text that begins with the character U+FEFF keeps it; before, the driver left it out.
