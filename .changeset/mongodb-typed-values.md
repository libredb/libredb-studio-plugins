---
"@libredb/provider-mongodb": patch
---

A typed value that is not written as its type is refused before anything is sent, with a sentence that names it: a `$numberInt` outside 32 bits, a `$date` written year first whose month does not have the day, a `$binary` whose `base64` or `subType` is not written as such, a `$timestamp` whose `t` or `i` is not a whole number, and a `$minKey` or `$maxKey` with a value other than 1.
