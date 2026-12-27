---
"@libredb/provider-mongodb": minor
---

A database chosen from the server's list no longer moves the login.
Where a user is typed and Authentication Database is empty, the connection dialog writes into it the database the connection named when the list was read, or `admin` where it named none.
A Studio whose SDK is older than the first one with `connection.dialog.loginContainer` refuses this manifest.
