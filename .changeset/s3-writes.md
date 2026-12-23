---
"@libredb/provider-s3": minor
---

The console runs eight writes, one per run: `aws s3 rm`, `cp`, `mb` and `rb`, and `aws s3api delete-object`, `copy-object`, `put-object-tagging` and `abort-multipart-upload`.
A connection runs them only where its new Writes field is Allowed; a connection saved before the field refuses every write, as does a read-only one, and agent mode and MCP never write.
Studio's editor asks before each one, and has the connection's name typed for all but a tag set and a new bucket, naming the object, version, upload or bucket and what cannot be undone.
Each write looks at its target first, so one that is not there is refused, and the answer says what was replaced or deleted and, where the server's answer is enough to name it, the command that brings it back.
A write whose answer did not arrive says that the server may have carried it out.
`mv`, `sync`, `--recursive` and `rb --force` are not run, and neither is a copy to or from a local file.
