---
"@libredb/provider-s3": patch
---

The Parquet preview now bundles hyparquet 1.35.1 and hyparquet-compressors 1.1.5.
A delta-encoded UINT32 column whose first value is above 2,147,483,647 now previews its real values, where 3,000,000,000 used to show as 852,516,352.
An LZ4 page whose last sequence carries no literals now decompresses.
