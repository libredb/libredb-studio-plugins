---
"@libredb/provider-postgres": minor
---

The connection dialog can fill Database from the server's own list, and says that an empty one shows every database the role can connect to.
A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.
