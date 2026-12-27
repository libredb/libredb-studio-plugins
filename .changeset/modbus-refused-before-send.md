---
"@libredb/provider-modbus": patch
---

A read request the package refuses, such as broken JSON, an unknown table or a count past the limit, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the device.
The sentences are the same.
