---
"@libredb/provider-cassandra": minor
---

A result is read from the server page by page as Studio asks for its rows, so a large one takes no more memory than the page that shows it.
A statement run without a row limit now answers every row; before, it answered the first 5000 and did not say that there were more.
A row larger than 32 MiB is not read: the statement is refused with the size of the row and what to select instead.
A statement that writes is sent once whatever it answers, and where its answer is too long to read the refusal says that it ran.
The object tree, the panels and the agent's reads refuse an answer of more than 32 MiB.
