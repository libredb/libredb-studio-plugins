---
"@libredb/provider-postgres": patch
---

What a connection reads from its socket is let go of as soon as it was read, and no longer waits for the garbage collector.
Large results read at the same time take less of the server's memory, and rows of many kilobytes are read faster.
