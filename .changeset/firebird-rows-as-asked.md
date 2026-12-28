---
"@libredb/provider-firebird": patch
---

The BLOBs of a result are read row by row as the page asks for the rows, so a page of rows with large BLOBs takes the memory of the rows it answers; before, the BLOBs of every row of the page were read first.
