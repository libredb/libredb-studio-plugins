---
"@libredb/provider-questdb": patch
---

A row whose arrays take 1 MiB or more together and have more than 250,000 items shows them as the server's own text, and the result says in which columns: read, they could take many times the size of that text.
A row with more than 2,000,000 values in its arrays is shown so too, where it was refused.
