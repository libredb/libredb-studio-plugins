---
"@libredb/provider-sdk": minor
---

`jsonListReader` in `@libredb/provider-sdk/net` also reads a list that stands deeper in the answer, named by the path of the objects around it, such as `["data", "result"]`.

`jsonSize` in `@libredb/provider-sdk/values` takes a bound on the lists and objects of a text by themselves (`containers`), for an answer that may hold millions of numbers in few lists, as vectors do.
