---
"@libredb/provider-sdk": patch
---

The next request in line takes the place of one that failed once the connection of that one has closed.
So a transport that is closed right behind a cancel or a failure opens no connection for a request that waited.
