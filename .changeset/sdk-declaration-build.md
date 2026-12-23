---
"@libredb/provider-sdk": patch
---

The internal declaration files under `dist/` are split and named differently, because the package's types are now built apart from its modules.
The import paths and the exported types stay the same.
