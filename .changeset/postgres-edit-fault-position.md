---
"@libredb/provider-postgres": patch
---

Where the server refuses an edited function or procedure, the error now points to the right place with an emoji before the fault, and in a `SQL_ASCII` database with any character outside ASCII before it.
Until now most emoji before the fault moved the place to the left, and in a `SQL_ASCII` database each character outside ASCII moved it to the right.
