---
"@libredb/provider-postgres": patch
---

An assistant's read that waits for its statement's end no longer keeps the values of the row it measured last, so many reads at once take less memory on Node.js.
