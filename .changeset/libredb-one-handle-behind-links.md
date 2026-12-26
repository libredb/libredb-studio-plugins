---
"@libredb/provider-libredb": patch
---

Two connections that name one database file, one of them by a symbolic link, now share one handle.
Each used to open the file on its own, and neither saw what the other saved.
A symbolic link into a directory that does not exist is refused by the name of that directory.
