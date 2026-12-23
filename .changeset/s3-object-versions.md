---
"@libredb/provider-s3": minor
---

An object with versions shows them in its Source, the newest 100 with their ids, dates and sizes, and a deleted object shows what is left of it.
`--version-id` reads one of them: `preview s3://bucket/key --version-id ID`, and on `aws s3api head-object` and `get-object-tagging`.
Versions on an object's row lists them in a tab, in a host whose Keys panel has a menu on its rows.
A server that ignores the version id, as Garage does, is told apart, so its current object is never shown as an older version.
A refused read of a version names `s3:GetObjectVersion`, the permission it needs, and for its tags `s3:GetObjectVersionTagging`, which Silo and RustFS check as `s3:GetObjectTagging`.
