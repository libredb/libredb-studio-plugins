---
"@libredb/provider-s3": patch
---

On Ceph, the read that follows the public access block of a bucket that has none no longer fails on the second body Ceph writes after that answer.
The connection is now closed after each read of a public access block, on every server.
