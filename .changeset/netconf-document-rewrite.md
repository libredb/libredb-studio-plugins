---
"@libredb/provider-netconf": patch
---

`providers/netconf/docs/netconf.md` is rewritten from the package's code and now covers its connection fields, what it supports, what it refuses, agent mode, how it was measured against a live server and its security notes.
The build reads TypeScript's compiler API from `@typescript/typescript6`.
The package is type-checked with TypeScript 7, a change to its development dependencies only.
The bundle carries the code of `@libredb/provider-sdk` 0.4.0.
