---
"@libredb/provider-sdk": patch
---

The validator refuses a field that cannot name a database as an alias in `connection.serverLevel.alsoNamedBy`, with the code `server-level-alias-role`: an alias is `database`, or a field the engine declares as its agent identity.
The contract says that a value of only white space in the server level's field or an alias counts as empty, and that a package raises `offset-unsupported` only before it sends a request of the statement.
The manifest schema does not change.
