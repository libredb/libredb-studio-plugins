---
"@libredb/provider-oracle": patch
---

A Service Name that holds a `?` is refused with the field to correct, where the driver read what follows as options of the connect string.
Options belong in the connection string.
