---
"@libredb/provider-mongodb": patch
---

A MongoDB database whose name holds a `%` or a `#` is opened by that name, where the driver read the character as part of the address before.
A Database Name that holds a `?` is refused: the driver read what follows as options before, and options go into the connection string.
