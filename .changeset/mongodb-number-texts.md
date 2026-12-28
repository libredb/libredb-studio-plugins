---
"@libredb/provider-mongodb": patch
---

A `$numberInt` or `$numberDouble` that is not written as such a number, such as `{"$numberInt": "abc"}`, is refused before anything is sent, as a `$numberLong` is.
A `$numberInt` such as `"1.5"` or `"1e3"` is refused too, where it was read as 1.
