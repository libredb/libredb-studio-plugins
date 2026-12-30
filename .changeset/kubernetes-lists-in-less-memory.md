---
"@libredb/provider-kubernetes": patch
---

A list takes less memory: of each object only what the statement shows is kept, `-o json` and `-o yaml` write each page's documents as it is read, and stop at the page that passes 16 MiB.
An answer of more than 4,194,304 values, or of more than 1,000,000 lists and objects, is read in a smaller page or refused, and the rows of one list may hold 32 MiB together.
