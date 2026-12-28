---
"@libredb/provider-mssql": minor
---

A result is read from the server as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
A batch still runs to its end, whatever part of its rows is read.
Of a batch with several results, the ones after the first are counted and not kept once they pass 256 KiB or 10,000 rows together.
A commit or a rollback waits for a result of its transaction that is still read, and closing the session cancels that result and rolls the transaction back; before, the driver refused them and kept the connection and the transaction.
A value of 32 MiB or more, which no page can show, is refused by name, and the server sends at most 64 MiB of one value to an editor's session.
An agent's read holds no more rows than its byte budget allows while it is measured.
A connection on which one batch or one transaction read more than 4 MiB is closed after it, or after a later batch where a transaction is open on it, since the kernel keeps a large receive buffer for it in Studio's memory; what a `SET` or a temporary table left in that session ends with it.
