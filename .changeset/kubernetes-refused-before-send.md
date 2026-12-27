---
"@libredb/provider-kubernetes": patch
---

A `get`, `describe` or `logs` whose object name no request can carry, such as `kubectl get pod Bad_Name` or `kubectl get configmap a,b`, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the cluster.
Every name of the command is now checked before its first request, so `kubectl get pod web Bad_Name` no longer reads `web` first.
The sentences are the same.
