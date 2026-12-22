---
"@libredb/provider-sdk": patch
---

The transports of `@libredb/provider-sdk/net` take an answer whose server writes more bytes than the answer has as the whole answer it is, where they failed the request as an answer cut short.
That holds for bytes past a `Content-Length`, after the last chunk, and after an answer that has no body, such as one to HEAD.
A Ceph Object Gateway answers some errors that way.
