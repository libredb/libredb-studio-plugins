---
"@libredb/provider-s3": minor
---

An object, and an older version of one, can be saved as a file, byte for byte as the server stores it: an object with `Content-Encoding: gzip` is saved as gzip.
The file is named after the key's last segment, and its type is the stored Content-Type, or the extension's where the server names none.
An object replaced or deleted while it is saved ends the save as changed, so no file is ever put together from two contents; on AWS S3, a key without `s3:ListBucket` is refused the read of a deleted object instead.
A key that can preview an object can save it; an older version takes `s3:GetObjectVersion`, as its preview does.
An archived object, a delete marker and an object the key may not read are refused in the words of the Source tab, and an agent or MCP session is refused every object.
The refusals of `aws s3 cp` and `aws s3api get-object` name the object's Download in Studio.
A host whose SDK is 0.7.0 or older refuses this manifest, which offers `objects.content` and states `hasContent` and `hasContentVersions`, so a host takes this release with SDK 0.8.0 beside it.
