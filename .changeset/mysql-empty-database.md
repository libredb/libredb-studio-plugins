---
"@libredb/provider-mysql": minor
---

A connection may leave Database empty: it then opens with no database selected, where the package refused the connection before, and monitoring covers every database the account can read, except the server's own.
A Database typed beside a connection string is now opened instead of the one the string names; it was ignored before.
Monitoring now works on the database a connection string names.
Analyze, Optimize and Check always write the database in front of the table, so a `USE` typed in the console cannot send them to another one.
They are refused where neither the request nor the connection names a database; ending a connection still works.
The connection dialog can fill Database from the server's own list, and says what an empty one means.
A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.
