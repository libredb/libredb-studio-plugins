---
"@libredb/provider-postgres": minor
---

The connection dialog can fill Database from the server's own list, and says that an empty one shows every database the role can connect to.
The notes on Materialize and RisingWave say to name a database there, since neither can list its databases on a connection that names none.
A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.
