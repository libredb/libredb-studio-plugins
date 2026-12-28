---
"@libredb/provider-mysql": minor
---

A result is read from the server as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
A statement still runs to its end, whatever part of its rows is read.
Of a `CALL` or a text of several statements, results after the first are counted and not kept once they pass 256 KiB or 10,000 rows together.
A row of 1 MiB and more is read in memory that is given back at once: the package says how large it is before it reads it, so Studio makes room for it first, and passes over one that nobody will see.
A row larger than 64 MiB, which no page can show, is refused by name where a page asks for it, once its statement ran to its end.
The agent's read refuses such a row that is over its byte budget before it is read, fails where its connection is lost in the middle of a result instead of waiting forever, and says so where a statement answers more than one result.
It answers a statement that has no result, such as `DO 1`, as one without rows, where it failed before.
A connection on which one statement read more than 4 MiB is closed after it, or after a later statement where a transaction is open on it, since the kernel keeps a large receive buffer for it in Studio's memory; what a `SET` or a temporary table left in that session ends with it.
Where the server's `net_write_timeout` is shorter than 30 seconds past the connection's statement timeout, each connection sets that number for its own session, so the server waits for rows that have not been asked for yet.
