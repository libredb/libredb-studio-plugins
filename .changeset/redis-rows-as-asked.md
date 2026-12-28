---
"@libredb/provider-redis": minor
---

A large reply is read from the server as Studio asks for its rows, so it takes no more memory than the page that shows it.
Each console command has a connection of its own while it runs, so a long one no longer keeps the other commands and the object tree waiting; a session opens at most 10 of them.
A `MULTI` left open belongs to the run that opened it, and the end of another user's run no longer discards it; the keys a `WATCH` names are watched for that run as well.
A value larger than 32 MiB is not read: the command says that it ran, how large the value is, and how to ask for a part of it.
