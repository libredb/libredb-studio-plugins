---
"@libredb/provider-libredb": patch
---

A command the console refuses, such as an unknown one or one with a missing argument, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the store.
The sentences are the same.
