---
"@libredb/provider-opcua": patch
---

A read request the package refuses, such as broken JSON, an unknown key or an empty text, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a configuration error (code `CONFIG_ERROR`), and an empty text as a query error, whose `outcome` read `unknown`.
The sentences are the same.
