---
"@libredb/provider-oracle": patch
---

A Service Name, or a Database Name that stands in for it, that holds a `?`, a `(` or a `)` is refused with the field to correct, since the character belongs to a connect string and not to a service name.
The driver read what follows a `?` as options of the connect string before.
