---
"@libredb/provider-etcd": minor
---

A key's value can be saved as a file, byte for byte, also one that is not text, under the key's last segment as its name.
A key changed while it is saved still gives the value it held when the save began, and the save is refused as changed where etcd has compacted that value away.
A Kubernetes protobuf or encrypted value and every key under a Kubernetes secrets root stay withheld, and an agent or MCP session is refused every value.
A host whose SDK is 0.7.0 or older refuses this manifest, which offers `objects.content` and states `hasContent`, so a host takes this release with SDK 0.8.0 beside it.
