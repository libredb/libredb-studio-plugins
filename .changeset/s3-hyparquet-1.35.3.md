---
"@libredb/provider-s3": patch
---

The package now bundles hyparquet 1.35.3.
A Parquet column that only the logical type declares to be a DATE or a DECIMAL now shows as a date or a decimal in the preview, not as the integer it is stored as.
