---
"@libredb/provider-dynamodb": patch
---

Items of very many small values are read in a fraction of the memory they took.
The items of an answer wait as their text, and the values of about 1 MiB of them are made at a time.
