---
"@libredb/provider-libredb": minor
---

`prefix` and `range` answer in pages: Studio shows the first rows of a large collection and loads the next ones when asked, where the whole collection was read before and could end Studio.

An agent's read stops at the first row past its budget.

The object tree and the tables panel stop at 4 MB of names, beside the 10,000 keys there were.
The folder "Key Prefixes", the overview's count of tables and the tables panel say so.

A value of more than 1 MB is shown as it is stored, and one of more than 32 MB is refused with its key and its size.
