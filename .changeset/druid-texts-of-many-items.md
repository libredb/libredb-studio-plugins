---
"@libredb/provider-druid": patch
---

Where a statement asks Druid for arrays with their items (`SET sqlStringifyArrays = false`), a row whose arrays take 1 MiB or more together and have more than 250,000 items shows them as the server's own text, and the result says in which columns: read, they could take many times the size of that text.
A statement that is cancelled while it still waits for a connection is over at once, and so is a session that closes with such statements.
A connection that is lost before Druid answered is told at once, and no longer after five seconds.
A statement whose connection fell silent is ended on the server.
