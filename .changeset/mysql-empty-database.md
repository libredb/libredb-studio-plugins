---
"@libredb/provider-mysql": minor
---

A connection may leave Database empty: it then opens with no database selected, where the package refused the connection before, and monitoring covers every database the account can read, except the server's own.
The health check of such a connection adds up no sizes and answers `N/A` for the database size.
A Database typed beside a connection string is now opened instead of the one the string names; the session ignored it before.
Monitoring now works on the database a connection string names.
Analyze, Optimize and Check run on the database the request names, else on the connection's own, and a `USE` typed in the console cannot send them to another one: the statement then writes the database in front of the table.
They are refused where neither the request nor the connection names a database; ending a connection still works.
A completion in the editor writes a table outside the connection's own database as `crm.orders`, and every table that way where the connection names none, until a `USE` typed in the console selects one.
The connection dialog can fill Database from the server's own list, and says what an empty one means.
A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.
