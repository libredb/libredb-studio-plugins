---
"@libredb/provider-mysql": minor
---

A result is read from the server as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
A statement still runs to its end, whatever part of its rows is read.
Of a `CALL` or a text of several statements, results after the first are counted and not kept once they pass 256 KiB or 10,000 rows together.
A row larger than 64 MiB, which no page can show, is refused by name.
Where the server's `net_write_timeout` is shorter than 30 seconds past the connection's statement timeout, each connection sets that number for its own session, so the server waits for rows that have not been asked for yet.
