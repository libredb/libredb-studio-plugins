---
"@libredb/provider-etcd": minor
---

A file can be put under a key, byte for byte, also one that is not text, of at most 1,572,864 bytes, on a connection that is not read-only.
A server's own request bound counts the key too, so an etcd with its default bound refuses a file a little below that.
Studio says first what the key holds, and a key written, deleted or made after that look is not overwritten: the upload ends as changed.
The value it replaces stays readable at its last revision until etcd's history is compacted, and a key that holds a lease keeps it.
A write whose answer is lost is reported as one that may have been stored, never as failed.
A key under a Kubernetes prefix and one that holds a Kubernetes protobuf or encrypted value take no file, and an agent or MCP session puts none.
A host whose SDK is 0.8.0 or older refuses this manifest, which offers `objects.upload` and states `takesUpload` and `writePaths.objectUpload`, so a host takes this release with SDK 0.9.0 beside it.
