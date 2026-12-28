---
"@libredb/provider-firebird": patch
---

The BLOBs of a result are read row by row as the page asks for the rows, so a page of rows with large BLOBs takes the memory of the rows it answers; before, the BLOBs of every row of the page were read first.
Every row of a result of more than 65,535 rows is answered where all of them are asked for; before, such a result ended early, one of 100,001 rows after 34,465.
