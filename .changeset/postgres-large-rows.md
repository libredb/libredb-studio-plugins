---
"@libredb/provider-postgres": minor
---

A row of 1 MiB and more is read in memory of its own size, which is given back once it is read; before, one of 30 MB took up to 100 MB, and now 60.
The package says how large such a row is before it reads it, so Studio makes room for it first, and passes over one that nobody will see.
A row larger than 64 MiB is refused only where it is asked for, once its statement ran to its end, so a transaction it runs in goes on; before, it closed the connection.
Such a row of a `COPY ... TO STDOUT` does not close the connection either.
A connection on which one statement read more than 4 MiB is closed after it, or after a later statement where a transaction is open on it, since the kernel keeps a large receive buffer for it in Studio's memory; what a `SET` or a temporary table left in that session ends with it.
