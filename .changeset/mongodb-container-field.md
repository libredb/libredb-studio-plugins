---
"@libredb/provider-mongodb": minor
---

The connection dialog can fill Database from the server's own list, and says that an empty one opens `test`.
A login refused on a connection that names a database and no Authentication Database says in which database the user was looked up, and the Authentication Database box no longer shows `admin` in grey while it is empty.
A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.
