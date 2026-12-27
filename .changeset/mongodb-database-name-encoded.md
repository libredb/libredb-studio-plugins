---
"@libredb/provider-mongodb": patch
---

A MongoDB database whose name holds a character with a meaning in an address, such as `%`, `?` or `#`, is opened by that name.
The driver read the character as part of the address before.
