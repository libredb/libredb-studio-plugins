---
"@libredb/provider-kubernetes": patch
---

The package now carries its own document, `providers/kubernetes/docs/kubernetes.md`, covering its connection fields, what it supports, what it refuses, agent mode and MCP, how it was measured against a live server and its security notes.
The README links to it.
Some type declarations in the source are reformatted, with no change in behaviour.
The package is type-checked with TypeScript 7, a change to its development dependencies only.
The bundle carries the code of `@libredb/provider-sdk` 0.4.0.
