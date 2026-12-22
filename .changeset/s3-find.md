---
"@libredb/provider-s3": minor
---

`find s3://bucket/prefix --name '*.tfstate'` finds objects without knowing their folder, with `--larger-than` and `--newer-than` beside `--name`.
S3 has no search, so it reads the listing: up to 50,000 keys a run, up to 500 matches shown, with the number of keys it read and a token to go on from.
Find on a bucket's row opens one in a tab.
`aws s3 ls --summarize` now counts every object it can read in 50 requests, not only the 500 rows it shows, and says when its totals are not complete.
Both stop asking for pages at four fifths of the query timeout, so a long listing on a slow server still shows what was read.
A host whose SDK is 0.7.0 or older refuses this manifest, whose row action leaves `activates` out, so a host takes this release with SDK 0.8.0 beside it.
