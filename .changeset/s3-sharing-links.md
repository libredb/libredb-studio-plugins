---
"@libredb/provider-s3": minor
---

`aws s3 presign s3://bucket/key` makes a link that opens one object without a key, for 15 minutes or for `--expires-in` seconds, one hour at most.
A connection makes links only where its new Sharing links field is Allowed; a connection saved before the field makes none.
The object is read with one HEAD first, so a link is never made to an object that is missing or that the key cannot read.
A link to an archived object says that it opens only once the object is restored.
The answer says until when the link works and which address it names.
Agent mode and MCP never make one.
