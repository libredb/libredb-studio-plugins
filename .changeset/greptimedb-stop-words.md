---
"@libredb/provider-greptimedb": patch
---

A read that is stopped before its first rows says that the server may go on computing it for some time, and its cancel is no longer answered as confirmed.
The document states what Cancel does to such a read.
