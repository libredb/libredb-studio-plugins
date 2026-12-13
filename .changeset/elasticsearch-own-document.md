---
"@libredb/provider-elasticsearch": patch
---

The package now carries its own documents, `providers/elasticsearch/docs/elasticsearch.md` and `providers/elasticsearch/docs/opensearch.md`, covering its connection fields, what it supports, what it refuses, agent mode and MCP, how it was measured against a live server and its security notes.
The README links to them.
The package is type-checked with TypeScript 7, a change to its development dependencies only.
The bundle carries the code of `@libredb/provider-sdk` 0.4.0.
