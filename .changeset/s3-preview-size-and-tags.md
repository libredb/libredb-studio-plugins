---
"@libredb/provider-s3": patch
---

The hex preview of a gzip-compressed object no longer names the part Studio decoded as the object's size: where more follows, it says how many decoded bytes are shown and that more follow.
The sentence above a gzip preview counts the decoded bytes that are shown, not all that were read.
The Metadata part of an object's Source shows its tags as a list of `Key` and `Value`, so a tag key that the server holds twice, as Ceph allows, is shown with both its values.
