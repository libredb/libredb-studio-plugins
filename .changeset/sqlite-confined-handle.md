---
"@libredb/provider-sqlite": minor
---

A session whose caller is denied file access now opens confined to its own database instead of being unsupported: a statement that names another file, such as `ATTACH` or `VACUUM INTO`, is refused by SQLite itself.
It needs Node.js 24.10 or later; on an earlier Node.js such a session is refused, and sessions with file access are unchanged.
