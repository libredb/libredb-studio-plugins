---
"@libredb/provider-libsql": patch
---

`providers/libsql/docs/libsql.md` is rewritten from the package's code and now covers its connection fields, what it supports, what it refuses, agent mode and MCP, its measurements, how it was measured against a live server and its security notes.
Some type declarations in the source are reformatted, with no change in behaviour.
The package is type-checked with TypeScript 7, a change to its development dependencies only.
The bundle carries the code of `@libredb/provider-sdk` 0.4.0.
