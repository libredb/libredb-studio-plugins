---
"@libredb/provider-mysql": patch
---

A statement refused because its values cannot be written into its text, on a server that cannot prepare statements, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the server.
A value refused after the server refused to prepare the statement is a query error, as before.
The sentences are the same.
