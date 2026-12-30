---
"@libredb/provider-milvus": patch
---

Each of the rows of a result with a dynamic key that is a number, such as `2024`, and each sparse vector with few entries takes a fraction of the memory it took: a small one of them took up to 12 KB, and takes 350 bytes.
