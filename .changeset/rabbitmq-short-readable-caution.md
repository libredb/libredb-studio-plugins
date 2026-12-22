---
"@libredb/provider-rabbitmq": patch
---

Test Connection says once, for the whole connection, how many classic or quorum queues the user can read and in how many virtual hosts.
It wrote a sentence for each of up to three virtual hosts before, with up to five queue names in each.
When a bound of the check left a queue unchecked, the count reads "at least" and the caution says so.
