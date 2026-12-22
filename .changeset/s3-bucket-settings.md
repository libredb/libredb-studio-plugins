---
"@libredb/provider-s3": minor
---

A bucket's Source shows its policy, lifecycle rules, CORS rules, default encryption, object lock, public access block and tags, beside its creation date, location and versioning.
A setting the bucket does not have is said to be absent, and a read the server refuses, does not implement or does not answer in time is a sentence in its own part.
The console reads them too, and a bucket's event notifications: `aws s3api get-bucket-policy`, `get-bucket-lifecycle-configuration`, `get-bucket-cors`, `get-bucket-tagging`, `get-bucket-encryption`, `get-object-lock-configuration`, `get-public-access-block` and `get-bucket-notification-configuration`.
Agent mode reads none of them.
