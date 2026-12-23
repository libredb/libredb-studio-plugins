---
"@libredb/provider-s3": patch
---

A console command that is refused before anything is sent is answered as one that was not sent.
The sentence was right already, but the answer's `outcome` read `unknown`, which tells an API client that the command may have run.
