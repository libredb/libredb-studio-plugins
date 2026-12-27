---
"@libredb/provider-druid": patch
---

A statement refused because Druid has no type for one of its parameters is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a database error with HTTP status 500 and the outcome `unknown`.
The sentences are the same.
