---
"@libredb/provider-meilisearch": patch
---

An answer of very many small values is read in a fraction of the memory and the time it took, unless it holds a number that JavaScript would round: 990,000 numbers take 29 MiB and 16 ms on Node.js, where they took 97 MiB and 390 ms.

An object with a member named by a number, such as `2024`, counts as ten of the 1,000,000 values an answer may hold, for what Node.js takes for it.

A result that is read part by part takes answers of at most 4 MiB for several documents, where one could hold 32 MiB: a larger one is asked for again with fewer documents, and the number grows again behind small answers. A single document may still take a whole answer. A read by `ids`, and one with a key that may not see the index's primary key, are one answer as before.
