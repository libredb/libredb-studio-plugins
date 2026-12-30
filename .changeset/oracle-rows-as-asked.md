---
"@libredb/provider-oracle": patch
---

A large result is read from the server as Studio asks for its rows, so it takes no more memory than the page that shows it, and its first rows come sooner.
A row of more than 32 MiB is refused with a sentence that says how to read a part of it.

A statement that follows a cancelled one no longer fails with ORA-01013.
Leaving a page ends the query behind it, unless that declares a function of its own.

An agent's read stops once it is past its byte budget.
