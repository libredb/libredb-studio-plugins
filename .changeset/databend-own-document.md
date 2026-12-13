---
"@libredb/provider-databend": patch
---

The package now carries its own document, `providers/databend/docs/databend.md`, covering its connection fields, what it supports, what it refuses, agent mode and MCP, how it was measured against a live server and its security notes.
The README links to it.
The package is type-checked with TypeScript 7, a change to its development dependencies only.
The bundle carries the code of `@libredb/provider-sdk` 0.4.0.
