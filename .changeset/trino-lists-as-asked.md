---
"@libredb/provider-trino": patch
---

Where the arrays, maps and rows of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the text the server wrote, and the result says in which columns, on Trino and on Presto.
Parsed, they could take many times the size of that text.

The rows of an assistant's read are held as text until its transaction was rolled back, and their values are made then.
