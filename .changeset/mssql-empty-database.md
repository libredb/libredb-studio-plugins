---
"@libredb/provider-mssql": minor
---

A connection may leave Database empty: the server then opens the login's default database, usually `master`, where the package refused the connection before.
A login whose default database cannot be opened reads the server's own reason, `Cannot open user default database. Login failed.`, instead of a failed login.
Update Statistics, Check Database and Rebuild Indexes are refused on a connection that names no database, on one table as well; ending a session still works.
Where the connection names no database, the agent profile's refusal over a missing `SHOWPLAN` says that the login's default database was checked, and how to repair it.
The connection dialog can fill Database from the server's own list, and says what an empty one opens.
A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.
