---
"@libredb/provider-mysql": patch
---

The `JSON` documents of a large result take less memory.
They are read a part of the result at a time, as Studio takes the rows, where every row that waited was read already.
Where the documents of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the server's own text, and the result says in which columns: parsed, they could take many times the size of that text.
A statement that ended its transaction is told so where a document of its small answer cannot be read too.
The rows of an assistant's read wait as the server sent them until its statement ended, and their values are made then.
An assistant's read counts such a row by that text too, so one close to the read's limit may be refused.
