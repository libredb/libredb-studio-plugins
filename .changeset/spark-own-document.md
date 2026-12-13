---
"@libredb/provider-spark": patch
---

The package now carries its own document, `providers/spark/docs/spark.md`, covering its connection fields, what it supports, what it refuses, how it was measured against a live server and its security notes.
The README links to it.
The heartbeat names its timers' types directly, with no change in behaviour.
The build's check that the entry module never statically imports the SDK's gRPC modules now also recognises the SDK at its path inside this repository.
The package is type-checked with TypeScript 7, a change to its development dependencies only.
The bundle carries the code of `@libredb/provider-sdk` 0.4.0.
