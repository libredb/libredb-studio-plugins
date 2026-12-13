---
"@libredb/provider-sqlite": patch
---

`providers/sqlite/docs/sqlite.md` is rewritten from the package's code and now covers its connection fields, where a statement runs, what it supports, what it refuses, how it was measured against a live server, its measurements and its security notes.
The package is type-checked with TypeScript 7, a change to its development dependencies only.
The bundle carries the code of `@libredb/provider-sdk` 0.4.0.
