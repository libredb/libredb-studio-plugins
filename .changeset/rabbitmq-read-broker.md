---
"@libredb/provider-rabbitmq": minor
---

The console reads seven more listings of the broker: `exchanges`, `bindings`, `policies`, `consumers`, `connections`, `channels` and `nodes`, as in `{"read": "consumers", "name": "orders"}`.
Each lists one virtual host or every one the user can list, found by a part of a name; `nodes` shows memory, disk, alarms, file descriptors and partitions.
A user with neither the `monitoring` nor the `administrator` tag sees its own consumers, connections and channels alone, and a warning says so.
A listing from a broker with its statistics off says that it is no proof when it is empty, and that its figures are missing when it is not.
A text that would read as JSON nested deeper than 64 levels, which a client can choose, is shown as base64, and a warning counts such cells.
