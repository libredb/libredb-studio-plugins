---
"@libredb/provider-firestore": patch
---

The documents of a query, a `doc()` and a `getAll()` are read from Firestore as Studio asks for them, where the whole answer was read before the first row was shown.
The first rows of a large result come as soon as its first documents did, later documents add the columns that none before them had, and the row count of such a result is told at its end.

Several large results that wait take about 4 MiB of memory each, and hold up no other statement.
An answer of more than 64 MiB is no longer refused; one document of more than 32 MiB as Firestore sends it, or with more than 2,200,000 values, lists and maps, is refused with what to select instead.
A document with more than 250,000 items in its lists and maps shows them as text.

`getAll()` asks for more than 100 documents in several requests, all as of the time of the first.
