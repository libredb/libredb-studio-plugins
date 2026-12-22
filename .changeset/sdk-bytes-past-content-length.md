---
"@libredb/provider-sdk": patch
---

The transports of `@libredb/provider-sdk/net` take an answer whose server writes more bytes than its `Content-Length` states as the whole answer it is, where they failed the request as an answer cut short.
A Ceph Object Gateway answers some errors that way.
