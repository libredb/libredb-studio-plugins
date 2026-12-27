---
"@libredb/provider-postgres": minor
---

A result is read from the server as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
A statement still runs to its end, whatever part of its rows is read.
Of a text of several statements, results after the first are counted and not kept once they pass 256 KiB or 10,000 rows together.
A row larger than 64 MiB, which no page can show, is refused by name.
A text that fails inside its own `BEGIN` is always rolled back at the end of its scope: the package now waits until the server has said that the transaction is still open.
A statement that outlives the five minutes of its transaction no longer ends the transaction opened after it.
A failure that ends its session is told once the session has ended, so the statement sent right after it gets another one; before, that one failed too.
