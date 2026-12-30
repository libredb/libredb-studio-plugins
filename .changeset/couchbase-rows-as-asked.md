---
"@libredb/provider-couchbase": patch
---

A large result is read as its rows are asked for, so it is no longer refused at 16 MiB and takes no more memory than the page that shows it.

- One row may take 32 MiB, 1,000,000 values and 255 levels of lists and objects; a larger one is refused with what to select instead.
- The count and the warnings of a large result are shown once it was read to its end, and its time is the one until its first rows came.
- A statement that only reads is ended on the server when its page is full, its call is cancelled or its connection closes.
- Any other statement runs to its end or its time limit: a cancel no longer stops a write half way, and its rows are dropped.
- A statement that Couchbase ends with another status than `success`, for example after Cancel Request, fails and says that its rows are not the whole result.
- A write whose connection breaks off says that it may have done a part of its work, and one that was read to its end as its connection closed says that it ran.
- Results that wait to be read no longer keep the object tree and the panels waiting.
- An answer that is not JSON fails the statement instead of showing an empty result.
