---
"@libredb/provider-netconf": patch
---

A read request the package refuses, such as a write word, broken JSON or a datastore the device does not serve, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the device.
The tree, the Keys panel and Source answer the same refusals the same way.
The sentences are the same.
