---
"@libredb/provider-cubrid": patch
---

A statement that is cancelled within a tenth of a second of its start is stopped as reliably under Node.js as under Bun.
The signal that stops it waited for no time there, and the server can lose one that comes so early.
