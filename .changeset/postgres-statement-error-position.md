---
"@libredb/provider-postgres": patch
---

Where the server names the place of a fault in a statement, the error states it, as LibreDB Studio 1.3 did.
The place is converted from the characters the server counts, or the bytes in a `SQL_ASCII` database, to UTF-16 code units, so an emoji before the fault does not move it.
A LibreDB Studio that does not read the position answers the error as before.
