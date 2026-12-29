---
"@libredb/provider-neo4j": minor
---

A row of more than 600,000 values, map keys counted, a map counted as three and a byte array as three and one more for every 16 bytes, is answered with its largest cells replaced by their sizes, where the bound was 2,000,000 before.
A row of more than 65,536 such values is read only when it is asked for, as one of more than 1 MiB is.

A map whose keys are numbers takes a fraction of the memory it took: a small one took 12 KB, and takes 350 bytes.

The size of a replaced value is told as `more than N bytes` in a record from 64 KiB on.

An agent's read stops at its byte budget, and its rows wait as text.
