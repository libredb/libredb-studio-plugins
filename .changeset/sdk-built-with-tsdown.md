---
"@libredb/provider-sdk": patch
---

The published package is built with tsdown instead of tsup, because tsup does not support TypeScript 7, and its declarations are written by TypeScript 7.
Every entry exports the same names as before, and a TypeScript 7 consumer type-checks against it with no path mapping.
