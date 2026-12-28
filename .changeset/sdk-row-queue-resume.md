---
"@libredb/provider-sdk": patch
---

`RowQueue.read` leaves the rows and the end that a driver hands over within its `resume` to the next read, where the read before it could say that the result was done and lose them.
