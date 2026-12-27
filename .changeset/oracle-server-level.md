---
"@libredb/provider-oracle": minor
---

A connection that leaves Database Name and Service Name empty lists the containers of its server, the root and every open pluggable database, and opens each through its service name.
A user who may not list them reads which grants are missing, instead of an empty list.
Such a connection still opens the service `ORCL` first; where the listener does not know it, it now opens the listener's default service, so it works on Oracle Free, and statements there ask for a container.
If your saved connection names neither and `ORCL` is the root of a container database, statements now ask for a container too: choose one, or write `ORCL` in Database Name to keep the connection as it was.
A Database Name or Service Name of only white space now counts as empty, so a connection whose blank name reached the root until now asks for a container as well.
A connection that names a database, a service or a connection string is unchanged.
The connection dialog can fill Database Name from the server's own list.
A Studio whose SDK is older than the first one with `connection.serverLevel.alsoNamedBy` refuses this manifest.
